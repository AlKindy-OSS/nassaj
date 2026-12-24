/** Builds release tarballs and a routed `fetch` for the asset-install tests; no network. */
import zlib from 'node:zlib';

/** One tar entry; `type` and `badSum` build the hostile ones. */
export type Entry = { name: string; data?: Buffer; type?: string; prefix?: string; badSum?: boolean };

function header(e: Entry): Buffer {
  const b = Buffer.alloc(512);
  b.write(e.name, 0, 100);
  b.write('0000755\0', 100);
  b.write('0000000\0', 108);
  b.write('0000000\0', 116);
  b.write(`${(e.data?.length ?? 0).toString(8).padStart(11, '0')}\0`, 124);
  b.write('00000000000\0', 136);
  b.write('        ', 148);
  b.write(e.type ?? '0', 156);
  b.write('ustar\0', 257);
  b.write('00', 263);
  if (e.prefix) b.write(e.prefix, 345, 155);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${(e.badSum ? sum + 1 : sum).toString(8).padStart(6, '0')}\0 `, 148);
  return b;
}

/** A gzipped ustar archive of `entries`. */
export function tarGz(entries: Entry[], trailer = Buffer.alloc(1024)): Buffer {
  const parts = entries.flatMap((e) => {
    const data = e.data ?? Buffer.alloc(0);
    return [header(e), data, Buffer.alloc((512 - (data.length % 512)) % 512)];
  });
  return zlib.gzipSync(Buffer.concat([...parts, trailer]));
}

/** fetch stub: url → response factory; records every requested url. */
export function fakeFetch(routes: Record<string, () => Response>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const route = routes[url];
    return route ? route() : new Response('nope', { status: 404 });
  }) as typeof fetch;
}
