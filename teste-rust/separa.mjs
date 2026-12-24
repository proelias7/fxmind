// node separa.mjs <cpuprofile> <fxpilot-sim.js> : reparte por nome de verdade, achado no pacote pela linha e coluna.
import { readFileSync } from 'node:fs'
const p = JSON.parse(readFileSync(process.argv[2])), src = readFileSync(process.argv[3], 'utf8').split('\n')
const by = new Map(p.nodes.map((n) => [n.id, n])), parent = new Map(); for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
const total = p.timeDeltas.reduce((a, b) => a + b, 0), self = new Map(), incl = new Map()
const nm = ({ callFrame: f }) => /fxpilot-sim/.test(f.url) ? `${f.functionName || '(anon)'}:${f.lineNumber + 1}:${f.columnNumber} «${(src[f.lineNumber] ?? '').slice(f.columnNumber, f.columnNumber + 70)}»` : f.functionName + ' ' + (f.url.startsWith('wasm') ? 'wasm' : f.url)
p.samples.forEach((id, i) => { const d = p.timeDeltas[i]; const k = nm(by.get(id)); self.set(k, (self.get(k) ?? 0) + d); const s = new Set(); for (let n = id; n !== undefined; n = parent.get(n)) { const w = nm(by.get(n)); if (!s.has(w)) { s.add(w); incl.set(w, (incl.get(w) ?? 0) + d) } } })
const show = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${(v / total * 100).toFixed(1)}% ${k}`).join('\n')
console.log('PROPRIO\n' + show(self, 25) + '\nSOMADO\n' + show(incl, 75))
