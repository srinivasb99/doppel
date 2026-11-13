import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM module without types
import { parseM3u8 } from "../capture/streams.mjs";

describe("parseM3u8", () => {
  it("reads a media playlist's segments and total duration", () => {
    const pl = parseM3u8("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ncall0.ts?v=1\n#EXTINF:3.5,\ncall1.ts?v=1\n#EXT-X-ENDLIST\n", "https://x.test/v/call.m3u8");
    expect(pl.segments.map((s: { url: string }) => s.url)).toEqual(["https://x.test/v/call0.ts?v=1", "https://x.test/v/call1.ts?v=1"]);
    expect(pl.duration).toBe(7.5);
    expect(pl.encrypted).toBe(false);
  });
  it("lists a master playlist's variants, and spots fMP4 init and encryption", () => {
    expect(parseM3u8("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=4000000\nhi.m3u8\n", "https://x.test/a/m.m3u8").variants).toEqual([
      { url: "https://x.test/a/low.m3u8", bandwidth: 800000 },
      { url: "https://x.test/a/hi.m3u8", bandwidth: 4000000 },
    ]);
    const f = parseM3u8('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\ns1.m4s\n', "https://x.test/b/p.m3u8");
    expect(f.init).toBe("https://x.test/b/init.mp4");
    expect(f.encrypted).toBe(true);
  });
});
