/**
 * Reads a font file's own family name (the name table), so bundler-renamed faces (__esbuild_b38aaf, __Inter_f367f3)
 * get the name their designer gave them. TTF/OTF, WOFF and WOFF2.
 */
import { brotliDecompressSync, inflateSync } from "node:zlib";

const WOFF2_TAGS = ["cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG", "EBDT", "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH", "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar", "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar", "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill"];

function readName(t: Buffer): string | null {
  if (t.length < 6) return null;
  const count = t.readUInt16BE(2);
  const strings = t.readUInt16BE(4);
  const found: Record<number, string> = {};
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    if (r + 12 > t.length) break;
    const platform = t.readUInt16BE(r);
    const nameId = t.readUInt16BE(r + 6);
    const len = t.readUInt16BE(r + 8);
    const off = strings + t.readUInt16BE(r + 10);
    if (![1, 16].includes(nameId) || off + len > t.length) continue;
    const raw = t.subarray(off, off + len);
    let s = "";
    if (platform === 0 || platform === 3) for (let k = 0; k + 1 < raw.length; k += 2) s += String.fromCharCode(raw.readUInt16BE(k));
    else s = raw.toString("latin1");
    s = s.replace(/\0/g, "").trim();
    if (s && (!found[nameId] || platform === 3)) found[nameId] = s;
  }
  return found[16] ?? found[1] ?? null;
}

const base128 = (b: Buffer, at: { i: number }) => {
  let v = 0;
  for (let k = 0; k < 5; k++) {
    const byte = b[at.i++];
    v = (v << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) return v;
  }
  return v;
};

export function fontFamilyFromFile(bytes: Uint8Array): string | null {
  try {
    const b = Buffer.from(bytes);
    const sig = b.toString("latin1", 0, 4);
    if (sig === "wOF2") {
      const n = b.readUInt16BE(12);
      const compressed = b.readUInt32BE(20);
      const at = { i: 48 };
      const tables: { tag: string; len: number }[] = [];
      for (let k = 0; k < n; k++) {
        const flags = b[at.i++];
        const idx = flags & 0x3f;
        const tag = idx === 63 ? b.toString("latin1", at.i, (at.i += 4)) : WOFF2_TAGS[idx];
        const version = flags >> 6;
        const orig = base128(b, at);
        const transformed = tag === "glyf" || tag === "loca" ? version === 0 : version !== 0;
        const len = transformed ? base128(b, at) : orig;
        tables.push({ tag, len });
      }
      const data = brotliDecompressSync(b.subarray(at.i, at.i + compressed));
      for (const pad of [false, true]) {
        let off = 0;
        for (const t of tables) {
          if (t.tag === "name") {
            const name = readName(data.subarray(off, off + t.len));
            if (name) return name;
            break;
          }
          off += pad ? (t.len + 3) & ~3 : t.len;
        }
      }
      return null;
    }
    if (sig === "wOFF") {
      const n = b.readUInt16BE(12);
      for (let k = 0; k < n; k++) {
        const r = 44 + k * 20;
        if (b.toString("latin1", r, r + 4) !== "name") continue;
        const off = b.readUInt32BE(r + 4);
        const comp = b.readUInt32BE(r + 8);
        const orig = b.readUInt32BE(r + 12);
        const raw = b.subarray(off, off + comp);
        return readName(comp < orig ? inflateSync(raw) : raw);
      }
      return null;
    }
    if (sig === "\0\x01\0\0" || sig === "OTTO" || sig === "true") {
      const n = b.readUInt16BE(4);
      for (let k = 0; k < n; k++) {
        const r = 12 + k * 16;
        if (b.toString("latin1", r, r + 4) === "name") return readName(b.subarray(b.readUInt32BE(r + 8), b.readUInt32BE(r + 8) + b.readUInt32BE(r + 12)));
      }
    }
  } catch {
    /* not a font we can read */
  }
  return null;
}
