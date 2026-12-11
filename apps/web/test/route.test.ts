import { describe, expect, it } from 'vitest';
import { parseRoute, routeUrl } from '../src/app/route';

describe('routes', () => {
  it('reads the library and a document with its choices', () => {
    expect(parseRoute('/', '')).toEqual({ page: 'library' });
    expect(parseRoute('/elsewhere', '')).toEqual({ page: 'library' });
    expect(parseRoute('/read/abc', '')).toEqual({ page: 'read', docId: 'abc', cleanupId: undefined, recordingId: undefined });
    expect(parseRoute('/read/abc', '?c=c1&r=none')).toEqual({ page: 'read', docId: 'abc', cleanupId: 'c1', recordingId: null });
  });

  it('writes "none" for an explicit none and leaves out "what was used last"', () => {
    expect(routeUrl({ page: 'read', docId: 'abc', cleanupId: null, recordingId: null })).toBe('/read/abc?c=none&r=none');
    expect(routeUrl({ page: 'read', docId: 'abc' })).toBe('/read/abc');
    expect(routeUrl({ page: 'read', docId: 'a b', cleanupId: 'c1' })).toBe('/read/a%20b?c=c1');
    const r = { page: 'read' as const, docId: 'x', cleanupId: 'c', recordingId: 'r' };
    const u = new URL('http://h' + routeUrl(r));
    expect(parseRoute(u.pathname, u.search)).toEqual(r);
  });
});
