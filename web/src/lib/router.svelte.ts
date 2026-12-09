// Hash router: #/path?query. Hash routing keeps deep links working behind any static host.
function parse() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, qs = ''] = raw.split('?');
  return { path, parts: path.split('/').filter(Boolean), query: new URLSearchParams(qs) };
}

export const route = $state(parse());

addEventListener('hashchange', () => Object.assign(route, parse()));

export function go(path: string) {
  location.hash = path;
}
