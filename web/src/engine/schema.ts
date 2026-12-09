// Entity registry, generated from shared/core/src/schema.rs (shared/types/schema.json).
import schemaJson from '../../../shared/types/schema.json';
import entitiesSql from '../../../shared/schema/001_entities.sql?raw';
import clientSql from '../../../shared/schema/002_client.sql?raw';

export type FieldKind = 'text' | 'int' | 'real' | 'bool' | 'json' | 'counter';

export interface EntityDef {
  name: string;
  table: string;
  has_specs: boolean;
  server_owned: boolean;
  client_fields: string[];
  fields: [string, FieldKind][];
}

export const ENTITIES: EntityDef[] = schemaJson.entities as EntityDef[];
export const SCHEMA_VERSION: number = schemaJson.version;
export const SPEC_PREFIX = 'spec.';
export const SCHEMA_SQL = { entities: entitiesSql, client: clientSql };

const byName = new Map(ENTITIES.map((e) => [e.name, e]));

export function entity(name: string): EntityDef {
  const e = byName.get(name);
  if (!e) throw new EngineError('unknown_entity', `unknown entity: ${name}`);
  return e;
}

export type FieldRef = { type: 'column'; name: string; kind: FieldKind } | { type: 'spec'; key: string };

export function validSpecKey(key: string): boolean {
  return /^[a-z0-9_]{1,40}$/.test(key);
}

export function resolve(def: EntityDef, field: string): FieldRef {
  const f = def.fields.find(([n]) => n === field);
  if (f) return { type: 'column', name: f[0], kind: f[1] };
  if (def.has_specs && field.startsWith(SPEC_PREFIX) && validSpecKey(field.slice(SPEC_PREFIX.length))) {
    return { type: 'spec', key: field.slice(SPEC_PREFIX.length) };
  }
  throw new EngineError('unknown_field', `unknown field ${def.name}.${field}`);
}

const isInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v);

export function checkValue(def: EntityDef, field: string, ref: FieldRef, v: unknown): void {
  let ok: boolean;
  if (ref.type === 'column') {
    if (v === null) ok = true;
    else
      switch (ref.kind) {
        case 'text':
          ok = typeof v === 'string' && v.length <= 16 * 1024;
          break;
        case 'int':
        case 'counter':
          ok = isInt(v);
          break;
        case 'real':
          ok = typeof v === 'number' && Number.isFinite(v);
          break;
        case 'bool':
          ok = typeof v === 'boolean';
          break;
        case 'json':
          ok = true;
          break;
      }
  } else {
    ok =
      v === null ||
      typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isFinite(v)) ||
      (typeof v === 'string' && v.length <= 512);
  }
  if (!ok) throw new EngineError('bad_value', `bad value for ${def.name}.${field}: ${JSON.stringify(v)}`);
}

export function clientMayWrite(def: EntityDef, field: string): boolean {
  return !def.server_owned || def.client_fields.includes(field);
}

export class EngineError extends Error {
  constructor(
    readonly code: 'unknown_entity' | 'unknown_field' | 'bad_value' | 'invalid_op',
    message: string,
  ) {
    super(message);
  }
}
