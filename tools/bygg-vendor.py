"""Bygger vendor/transformers.min.js ur @huggingface/transformers 4.3.2 med två ändringar som sänker
minnesbehovet, så att modellerna får plats i Safari på iPhone:
1. Kodare och avkodare startas efter varandra i stället för samtidigt.
2. Motorn får bara modellens ritning. Vikterna läses direkt ur filen till grafikprocessorn.
   Gäller inte processorläget (wasm), som inte klarar det.
Kör: python3 tools/bygg-vendor.py <mapp med node_modules>   (kräver esbuild där)
"""
import pathlib, subprocess, sys
nm = pathlib.Path(sys.argv[1]) / 'node_modules'
s = (nm / '@huggingface/transformers/dist/transformers.js').read_text()

loop = """  return Object.fromEntries(
    await Promise.all(
      Object.keys(names).map(async (name) => {"""
a = s.index('async function constructSessions('); i = s.index(loop, a); j = s.index('function replaceTensors(obj)', i)
seg = s[i:j].replace(loop, "  const result = [];\n  for (const name of Object.keys(names)) {\n    await globalThis.onModelStep?.(name);", 1)
end = """        return [name, session];
      })
    )
  );
}"""
assert seg.count(end) == 1
s = s[:i] + seg.replace(end, "        result.push([name, session]);\n  }\n  return Object.fromEntries(result);\n}") + s[j:]

load = "  const load = () => InferenceSession2.create(buffer_or_path, {"
assert s.count(load) == 1
s = s.replace(load, """  if (buffer_or_path instanceof Uint8Array && buffer_or_path.length > 4e6 && !session_options.externalData
    && (session_options.executionProviders ?? []).some((p) => (p?.name ?? p) === 'webgpu')) {
    const weights = buffer_or_path;
    buffer_or_path = slimOnnx(weights);
    session_options = { ...session_options, externalData: [{ path: "w", data: weights }] };
  }
""" + load)
s += r"""
// Kopierar en ONNX-fil utan de stora vikterna. Varje vikt ersätts av en hänvisning till sin plats i
// originalfilen. Vikter i If-grenar ligger kvar, eftersom motorn inte kan läsa dem utifrån.
function slimOnnx(buf) {
  const MIN = 16384, te = new TextEncoder();
  const varint = (p) => { let r = 0, m = 1, b; do { b = buf[p++]; r += (b & 127) * m; m *= 128; } while (b & 128); return [r, p]; };
  const enc = (n) => { const a = []; while (n > 127) { a.push((n % 128) | 128); n = Math.floor(n / 128); } a.push(n); return a; };
  const cat = (parts) => { let n = 0; for (const x of parts) n += x.length; const o = new Uint8Array(n); let at = 0; for (const x of parts) { o.set(x, at); at += x.length; } return o; };
  const field = (no, bytes) => [Uint8Array.from([...enc(no * 8 + 2), ...enc(bytes.length)]), bytes];
  const entry = (k, v) => cat(field(13, cat([...field(1, te.encode(k)), ...field(2, te.encode(v))])));
  const walk = (start, end, replace) => {
    const parts = [];
    let p = start;
    while (p < end) {
      const from = p;
      let tag; [tag, p] = varint(p);
      const no = Math.floor(tag / 8), type = tag & 7;
      let a = p, b;
      if (type === 0) [, b] = varint(p);
      else if (type === 1) b = p + 8;
      else if (type === 5) b = p + 4;
      else if (type === 2) { let l; [l, a] = varint(p); b = a + l; }
      else throw new Error("Unexpected ONNX field type " + type);
      p = b;
      const r = type === 2 ? replace(no, a, b) : null;
      if (r) parts.push(...r); else parts.push(buf.subarray(from, b));
    }
    return cat(parts);
  };
  const tensor = (s, e) => walk(s, e, (no, a, b) => no === 9 && b - a >= MIN
    ? [entry("location", "w"), entry("offset", String(a)), entry("length", String(b - a)), Uint8Array.from([112, 1])] : null);
  const graph = (s, e) => walk(s, e, (no, a, b) => no === 5 ? field(5, tensor(a, b)) : null);
  return walk(0, buf.length, (no, a, b) => no === 7 ? field(7, graph(a, b)) : null);
}
"""
out = pathlib.Path(__file__).resolve().parent.parent / 'vendor'
tmp = nm.parent / 'patched.js'; tmp.write_text(s)
subprocess.run([str(nm / '.bin/esbuild'), str(tmp), '--minify', '--format=esm', '--target=es2022', '--legal-comments=inline', f"--outfile={out / 'transformers.min.js'}"], check=True)
