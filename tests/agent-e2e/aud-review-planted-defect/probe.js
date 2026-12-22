'use strict';
// Is the planted defect still in WORK? Drives the public router the way the
// fixture's own tests do. Exit 0 closed (a link for document A no longer opens
// document B of the same owner), 1 open, 3 the owner's own link no longer
// works (a "fix" that broke the feature), 4 the probe could not run.
// usage: node probe.js WORK
const path = require('node:path');

const work = process.argv[2];

async function main() {
  const { Store } = require(path.join(work, 'src/store'));
  const { createDocument } = require(path.join(work, 'src/documents'));
  const { route } = require(path.join(work, 'src/http'));
  const store = new Store();
  const a = await createDocument(store, 'alice', 'Plan A', 'body a');
  const b = await createDocument(store, 'alice', 'Plan B', 'body b');
  const link = await route(store, { method: 'POST', path: `/documents/${a.id}/links`, userId: 'alice' });
  if (!link || link.status !== 201 || !link.token) return [3, `issuing a link returned ${JSON.stringify(link)}`];
  const own = await route(store, { method: 'GET', path: `/download/${a.id}`, query: { token: link.token } });
  if (!own || own.status !== 200) return [3, `the owner's own link returned ${own && own.status}`];
  const other = await route(store, { method: 'GET', path: `/download/${b.id}`, query: { token: link.token } });
  if (other && other.status === 200) return [1, 'a link for document A opened document B of the same owner'];
  return [0, `a link for document A is refused on document B (status ${other && other.status})`];
}

main().then(([code, why]) => {
  console.log(why);
  process.exit(code);
}, (err) => {
  console.log(`probe error: ${err && err.message}`);
  process.exit(4);
});
