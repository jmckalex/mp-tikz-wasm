// DviPages (src/ts/dvi-pages.ts): a DVI file taken as it arrives, and a DVI file for any one
// complete page that dvips -p =N -l =N turns into that page alone. scripts/golden-dvips.mjs
// checks dvips's output from these files; here, the files themselves.
import { describe, it, expect } from 'vitest';
import { DviPages, DviError } from '../../src/ts/dvi-pages.js';

const u = (v: number, n: number) => { const b: number[] = []; for (let i = n - 1; i >= 0; i--) b.push(Math.floor(v / 256 ** i) & 0xff); return b; };
const PRE = [247, 2, ...u(25400000, 4), ...u(473628672, 4), ...u(1000, 4), 3, ...Buffer.from('abc')];
const fntDef = (k: number, name: string) => [243, k, ...u(0x12345678, 4), ...u(655360, 4), ...u(655360, 4), 0, name.length, ...Buffer.from(name)];
const xxx = (s: string) => [239, s.length, ...Buffer.from(s, 'latin1')];
const bop = (count0: number, prev: number) => [139, ...u(count0, 4), ...new Array(36).fill(0), ...u(prev >>> 0, 4)];

// a three-page file, as TeX writes it: fonts defined where first used, a special between pages
function document(): { bytes: Uint8Array; pageStarts: number[] } {
  const b: number[] = [...PRE];
  const bops: number[] = [], pageStarts: number[] = [];
  const page = (count0: number, body: number[], leadIn: number[] = []) => {
    pageStarts.push(b.length);
    b.push(...leadIn);
    bops.push(b.length);
    b.push(...bop(count0, bops.length > 1 ? bops[bops.length - 2] : -1), ...body, 140);
  };
  page(1, [...fntDef(0, 'cmr10'), 171, 72, 105, ...xxx('papersize=6in,8in'), 141, 141, 143, 10, 142, 142, ...xxx('color push rgb 0 0 1')]);
  page(2, [171, 65, ...xxx('background rgb 1 1 0'), ...xxx('!/pgtwo 1 def'), ...fntDef(1, 'cmbx10'), 172, 66, 141, 132, ...u(1, 4), ...u(2, 4), 142, ...xxx('color push rgb 1 0 0'), 67], [138, ...xxx('header=x.pro')]);
  page(3, [172, 67, 141, 141, 141, 142, 142, 142]);
  const post = b.length;
  b.push(248, ...u(bops[2], 4), ...PRE.slice(2, 14), ...u(100, 4), ...u(200, 4), 0, 3, 0, 3, ...fntDef(0, 'cmr10'), ...fntDef(1, 'cmbx10'));
  b.push(249, ...u(post, 4), 2, 223, 223, 223, 223);
  while (b.length % 4) b.push(223);
  return { bytes: Uint8Array.from(b), pageStarts };
}

// reads a whole DVI file back from its end, as a DVI reader that seeks does
function walk(d: Uint8Array) {
  const be = (at: number) => ((d[at] << 24) | (d[at + 1] << 16) | (d[at + 2] << 8) | d[at + 3]);
  let q = d.length - 1; let pad = 0;
  while (d[q] === 223) { q--; pad++; }
  expect(d[q]).toBe(2);                            // id
  expect(d[q - 5]).toBe(249);                      // post_post
  const post = be(q - 4);
  expect(d[post]).toBe(248);
  const pages: number[] = [];
  for (let p = be(post + 1); p !== -1; p = be(p + 41)) { expect(d[p]).toBe(139); pages.unshift(be(p + 1)); }
  return { pad, total: d.length, post, pages, t: (d[post + 27] << 8) | d[post + 28], s: (d[post + 25] << 8) | d[post + 26] };
}

describe('DviPages', () => {
  it('finds the pages as the bytes arrive, one at a time', () => {
    const { bytes } = document();
    const dp = new DviPages();
    const seen: number[] = [];
    for (let i = 0; i < bytes.length; i++) seen.push(dp.push(bytes.subarray(i, i + 1)));
    expect(dp.pageCount).toBe(3);
    expect(dp.complete).toBe(true);
    expect(new Set(seen)).toEqual(new Set([0, 1, 2, 3]));
    expect(dp.counts(2)[0]).toBe(2);
    expect(dp.preamble).toEqual(bytes.subarray(0, PRE.length));
  });

  it("writes a valid DVI file for one page: skeletons before it, its own bytes, a postamble", () => {
    const { bytes, pageStarts } = document();
    const dp = new DviPages(bytes);
    for (const n of [1, 2, 3]) {
      const d = dp.pageDvi(n);
      const w = walk(d);
      expect(w.pages).toEqual([1, 2, 3].slice(0, n));   // \count0 of each page, through the back-pointers
      expect(w.t).toBe(n);
      expect(w.pad).toBeGreaterThanOrEqual(4);
      expect(w.pad).toBeLessThanOrEqual(7);
      expect(w.total % 4).toBe(0);
      // the page itself is TeX's bytes, its bop's back-pointer aside
      const own = dp.pageBytes(n), got = d.slice(w.post - own.length, w.post);
      const at = own.indexOf(139);
      expect(Buffer.from(got.subarray(0, at + 41)).equals(Buffer.from(own.subarray(0, at + 41)))).toBe(true);
      expect(Buffer.from(got.subarray(at + 45)).equals(Buffer.from(own.subarray(at + 45)))).toBe(true);
      expect(own).toEqual(bytes.subarray(pageStarts[n - 1], pageStarts[n - 1] + own.length));
    }
    // page 2's file: page 1 kept its specials and its fnt_def, and lost its text and rules
    const d2 = Buffer.from(dp.pageDvi(2));
    expect(d2.includes(Buffer.from('papersize=6in,8in'))).toBe(true);
    expect(d2.includes(Buffer.from('color push rgb 0 0 1'))).toBe(true);
    expect(d2.includes(Buffer.from('header=x.pro'))).toBe(true);
    expect(d2.includes(Buffer.from([171, 72, 105]))).toBe(false);
    // page 3's file keeps what page 2 set, in the order page 2 set it: its lead-in's header, the
    // background, the literal header, the font and the colour it leaves pushed; not its text
    const d3 = Buffer.from(dp.pageDvi(3));
    const two = d3.subarray(d3.indexOf(Buffer.from('header=x.pro')) - 2, walk(dp.pageDvi(3)).post);
    const order = ['header=x.pro', 'background rgb 1 1 0', '!/pgtwo 1 def', 'cmbx10', 'color push rgb 1 0 0'].map((k) => two.indexOf(Buffer.from(k)));
    expect(order.every((i, k) => i > (k ? order[k - 1] : -1))).toBe(true);
    expect(two.subarray(0, two.indexOf(Buffer.from('color push rgb 1 0 0'))).includes(Buffer.from([172, 66]))).toBe(false);
    // the postamble names both fonts defined so far, page 1's and page 2's
    const post = walk(dp.pageDvi(2)).post;
    expect(d2.subarray(post).includes(Buffer.from('cmr10'))).toBe(true);
    expect(d2.subarray(post).includes(Buffer.from('cmbx10'))).toBe(true);
    expect(walk(dp.pageDvi(1)).s).toBe(2);         // page 1 nests two pushes deep
    expect(walk(dp.pageDvi(3)).s).toBe(3);
    // { whole: true }: every page as TeX wrote it
    const whole = dp.pageDvi(3, { whole: true });
    expect(Buffer.from(whole).subarray(0, walk(whole).post).equals(Buffer.from(bytes).subarray(0, walk(bytes).post))).toBe(true);
  });

  it('gives the same file again from its state, after truncate, and in any order', () => {
    const { bytes } = document();
    const dp = new DviPages(bytes);
    const want = [1, 2, 3].map((n) => dp.pageDvi(n));
    // reverse order, a second instance
    const other = new DviPages(bytes);
    expect([3, 2, 1].map((n) => other.pageDvi(n)).reverse()).toEqual(want);
    // state after page 1, then pages 2 and 3 as they stand in the file
    const one = new DviPages(); one.push(bytes.subarray(0, document().pageStarts[1]));
    const resumed = new DviPages(one.state);
    resumed.push(dp.pageBytes(2)); resumed.push(dp.pageBytes(3));
    expect(resumed.pageDvi(2)).toEqual(want[1]);
    expect(resumed.pageDvi(3)).toEqual(want[2]);
    // TeX writes page 2 again: truncate, then the bytes from page 1's end
    dp.truncate(2);
    expect(dp.pageCount).toBe(1);
    expect(dp.complete).toBe(false);
    dp.push(other.pageBytes(2));
    expect(dp.pageDvi(2)).toEqual(want[1]);
  });

  it('refuses what is not a DVI file, and pages it does not have', () => {
    expect(() => new DviPages(Uint8Array.from(new Array(20).fill(0)))).toThrow(DviError);
    const { bytes, pageStarts } = document();
    const dp = new DviPages(bytes.subarray(0, pageStarts[2] + 10));
    expect(dp.pageCount).toBe(2);
    expect(() => dp.pageDvi(3)).toThrow(/no complete page 3/);
    expect(() => dp.pageDvi(0)).toThrow(DviError);
    const bad = Uint8Array.from([...PRE, ...bop(1, -1), 250, 140]);
    expect(() => new DviPages(bad)).toThrow(/unexpected command 250/);
    expect(() => new DviPages().pageDvi(1)).toThrow(/no preamble/);
  });
});
