/* Finding a document in the library by id, id prefix or title. */
import type { DocumentInfo } from '@reader/shared';

export function resolveDoc(docs: DocumentInfo[], q: string): DocumentInfo {
  const exact = docs.find((d) => d.id === q);
  if (exact) return exact;
  const byId = q.length >= 6 ? docs.filter((d) => d.id.startsWith(q)) : [];
  const byTitle = docs.filter((d) => `${d.title} ${d.name}`.toLowerCase().includes(q.toLowerCase()));
  const hits = byId.length ? byId : byTitle;
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`no document matches “${q}” (see: list)`);
  throw new Error(`“${q}” matches ${hits.length} documents:\n${hits.map((d) => `  ${d.id.slice(0, 12)}  ${d.title || d.name}`).join('\n')}`);
}
