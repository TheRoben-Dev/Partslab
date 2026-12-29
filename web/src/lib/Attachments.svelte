<script lang="ts">
  import { db, data, readOnly } from './client.svelte';
  import { prepareUpload } from './images';

  let { ownerType, ownerId }: { ownerType: string; ownerId: string } = $props();

  type Att = { id: string; kind: string; sha256: string; mime: string; size: number; filename: string | null };
  let atts = $state<Att[]>([]);
  let urls = $state<Record<string, string | null>>({});
  let busy = $state(false);
  let dragging = $state(false);
  let kind = $state('photo');

  $effect(() => {
    void data.version;
    db.listAttachments(ownerType, ownerId).then(async (rows) => {
      atts = rows;
      for (const a of rows) {
        if (a.sha256 in urls && urls[a.sha256]) continue;
        const bytes = await db.readBlob(a.sha256);
        urls[a.sha256] = bytes ? URL.createObjectURL(new Blob([bytes], { type: a.mime })) : null;
      }
    });
  });

  $effect(() => () => Object.values(urls).forEach((u) => u && URL.revokeObjectURL(u)));

  async function add(files: FileList | File[] | null) {
    if (!files?.length) return;
    busy = true;
    try {
      for (const f of files) {
        const up = await prepareUpload(f);
        const k = f.type === 'application/pdf' && kind === 'photo' ? 'document' : kind;
        await db.addAttachment(ownerType, ownerId, k, up.name, up.mime, up.bytes);
      }
    } finally {
      busy = false;
    }
  }

  function drop(e: DragEvent) {
    e.preventDefault();
    dragging = false;
    if (!readOnly()) void add(e.dataTransfer?.files ?? null);
  }

  const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
</script>

<div class="att" class:dragging role="group" aria-label="Photos and files"
  ondragover={(e) => { e.preventDefault(); dragging = !readOnly(); }} ondragleave={() => (dragging = false)} ondrop={drop}>
  <div class="grid-att">
    {#each atts as a (a.id)}
      <figure>
        {#if urls[a.sha256] && a.mime.startsWith('image/')}
          <a href={urls[a.sha256]} target="_blank" rel="noopener"><img src={urls[a.sha256]} alt={a.filename ?? a.kind} loading="lazy" /></a>
        {:else if urls[a.sha256]}
          <a class="doc" href={urls[a.sha256]} target="_blank" rel="noopener" download={a.filename}>{a.mime === 'application/pdf' ? 'PDF' : 'FILE'}</a>
        {:else}
          <div class="doc muted" title="Not on this device yet; it downloads on the next sync">…</div>
        {/if}
        <figcaption><span class="chip">{a.kind}</span> <span class="muted">{kb(a.size)}</span>
          {#if !readOnly()}<button type="button" class="x" aria-label="Remove {a.filename}" onclick={() => db.remove('attachment', a.id)}>×</button>{/if}
        </figcaption>
      </figure>
    {/each}
  </div>
  {#if readOnly()}{#if !atts.length}<p class="muted">No photos or files.</p>{/if}{:else}
  <div class="row add">
    <select bind:value={kind} aria-label="Attachment type" style="width:8.5rem">
      <option value="photo">Photo</option><option value="receipt">Receipt</option><option value="manual">Manual</option><option value="document">Document</option>
    </select>
    <label class="btn primary cam">📷 Camera<input type="file" accept="image/*" capture="environment" onchange={(e) => add(e.currentTarget.files)} /></label>
    <label class="btn">Choose files<input type="file" accept="image/*,application/pdf" multiple onchange={(e) => add(e.currentTarget.files)} /></label>
    {#if busy}<span class="muted">Saving…</span>{:else}<span class="muted hint">or drop files here</span>{/if}
  </div>
  {/if}
</div>

<style>
  .att { border: 1px dashed transparent; border-radius: var(--radius); padding: .25rem; }
  .att.dragging { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 6%, transparent); }
  .grid-att { display: grid; gap: .6rem; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); margin-bottom: .6rem; }
  figure { margin: 0; }
  img, .doc { width: 100%; aspect-ratio: 1; object-fit: cover; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); display: grid; place-items: center; font: 600 .9rem var(--mono); }
  figcaption { display: flex; align-items: center; gap: .3rem; font-size: .72rem; margin-top: .2rem; }
  .x { all: unset; margin-left: auto; cursor: pointer; color: var(--muted); padding: 0 .3rem; }
  .add label.btn { margin: 0; font-size: .9rem; color: var(--text); }
  .add label.btn.primary { color: var(--accent-ink); }
  .add input[type='file'] { display: none; }
  @media (min-width: 721px) { .cam { display: none !important; } }
  @media (max-width: 720px) { .hint { display: none; } }
</style>
