import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectInput } from '../src/validation';
const base = { name: 'Simple project', tagline: 'A project without classification', description: 'A valid idea-stage project without a required category or type.', stage: 'idea', tags: [] };
test('new projects do not require category or type selection', () => {
 const value = projectInput.parse(base);
 assert.equal(value.category, 'other');
 assert.equal(value.kind, undefined);
});
test('legacy category and type metadata remains valid', () => {
 const value = projectInput.parse({ ...base, category: 'design', kind: 'game' });
 assert.equal(value.category, 'design');
 assert.equal(value.kind, 'game');
});
test('unsupported classification values are still rejected', () => {
 assert.equal(projectInput.safeParse({ ...base, category: 'unexpected' }).success, false);
 assert.equal(projectInput.safeParse({ ...base, kind: 'unexpected' }).success, false);
});

test('projects keep one icon outside the five-screenshot limit', () => {
 const screen = (n: number) => ({ id: `cm4pyxctw000${n}ys00kp5duz13`, kind: 'web' as const });
 const icon = (n: number) => ({ id: `cm4pyxctw000${n}ys00kp5duz14`, kind: 'icon' as const });
 const screens = [1, 2, 3, 4, 5].map(screen);
 assert.equal(projectInput.safeParse({ ...base, images: [...screens, icon(6)] }).success, true);
 assert.equal(projectInput.safeParse({ ...base, images: [...screens, screen(6)] }).success, false);
 assert.equal(projectInput.safeParse({ ...base, images: [screens[0], icon(6), icon(7)] }).success, false);
});

test('projects accept store and other links, kept when omitted', () => {
 const links = [
  { url: 'https://play.google.com/store/apps/details?id=org.vhouse.demo' },
  { url: 'https://cafebazaar.ir/app/org.vhouse.demo', label: 'بازار' },
  { url: 'https://myket.ir/app/org.vhouse.demo' },
  { url: 'https://apps.apple.com/app/id123456789' },
 ];
 const value = projectInput.parse({ ...base, links });
 assert.equal(value.links?.length, 4);
 assert.equal(value.links?.[0].label, '');
 assert.equal(projectInput.parse(base).links, undefined);
 assert.equal(projectInput.safeParse({ ...base, links: [{ url: 'javascript:alert(1)' }] }).success, false);
 assert.equal(projectInput.safeParse({ ...base, links: [links[0], links[0]] }).success, false);
 assert.equal(projectInput.safeParse({ ...base, links: Array.from({ length: 9 }, (_, n) => ({ url: `https://example.com/${n}` })) }).success, false);
});
