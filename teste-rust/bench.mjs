import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import { basename, join, relative } from "node:path";
import { inflateRawSync } from "node:zlib";

//#region geo/rsc.ts
/** Magic dos recursos do RAGE ("RSC7"). */
const RSC7 = 927159122;
/** Início da seção virtual, das estruturas, e da física, dos pontos das texturas: um ponteiro é um endereço numa delas. */
const [VIRTUAL, PHYSICAL] = [1342177280, 1610612736];
/** O tamanho que uma seção tem descomprimida, em páginas somadas nos bits de `flags`. */
function sizeOf(flags) {
	const bits = (from, count) => flags >>> from & (1 << count) - 1;
	const pages = bits(27, 1) + bits(26, 1) * 2 + bits(25, 1) * 4 + bits(24, 1) * 8 + bits(17, 7) * 16 + bits(11, 6) * 32 + bits(7, 4) * 64 + bits(5, 2) * 128 + bits(4, 1) * 256;
	return (512 << bits(0, 4)) * pages;
}
var UnreadableResource = class extends Error {};
/** Um recurso RSC7 já descomprimido, lido pelos endereços virtuais que ele usa. */
var Rsc = class {
	view;
	version;
	/** Onde a seção física começa: logo depois da virtual. */
	#physical;
	constructor(bytes) {
		const head = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (bytes.length < 16 || head.getUint32(0, true) !== RSC7) {
			const magic = Buffer.from(bytes.subarray(0, 4)).toString("latin1");
			if (magic === "FXAP") throw new UnreadableResource("criptografado pelo escrow (FXAP)");
			if (magic === "vers") throw new UnreadableResource("ponteiro do Git LFS: rode `git lfs pull`");
			throw new UnreadableResource("não é um recurso RSC7");
		}
		this.version = head.getUint32(4, true);
		this.#physical = sizeOf(head.getUint32(8, true));
		let data;
		try {
			data = inflateRawSync(bytes.subarray(16));
		} catch {
			throw new UnreadableResource("conteúdo criptografado ou corrompido");
		}
		this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	}
	/** Deslocamento no arquivo de um ponteiro gravado em `at`, ou undefined se nulo ou fora das seções. */
	pointer(at) {
		const address = this.view.getUint32(at, true);
		const offset = address >= PHYSICAL ? address - PHYSICAL + this.#physical : address - VIRTUAL;
		return address === 0 || offset < 0 || offset >= this.view.byteLength ? void 0 : offset;
	}
	u8 = (at) => this.view.getUint8(at);
	u16 = (at) => this.view.getUint16(at, true);
	i16 = (at) => this.view.getInt16(at, true);
	u32 = (at) => this.view.getUint32(at, true);
	f32 = (at) => this.view.getFloat32(at, true);
	/** Um pedaço do arquivo, sem copiar; undefined se passa do fim. */
	bytes = (at, length) => at + length > this.view.byteLength ? void 0 : new Uint8Array(this.view.buffer, this.view.byteOffset + at, length);
	/** Um texto terminado em zero. */
	text(at) {
		let end = at;
		while (end < this.view.byteLength && this.u8(end) !== 0) end++;
		return Buffer.from(this.view.buffer, this.view.byteOffset + at, end - at).toString("latin1");
	}
	vec3 = (at) => [
		this.f32(at),
		this.f32(at + 4),
		this.f32(at + 8)
	];
};
const IDENTITY = [
	1,
	0,
	0,
	0,
	1,
	0,
	0,
	0,
	1,
	0,
	0,
	0
];
function apply(m, x, y, z) {
	return [
		x * m[0] + y * m[3] + z * m[6] + m[9],
		x * m[1] + y * m[4] + z * m[7] + m[10],
		x * m[2] + y * m[5] + z * m[8] + m[11]
	];
}
/** A transformação que aplica `inner` e depois `outer`. */
function compose(outer, inner) {
	if (outer === IDENTITY) return inner;
	if (inner === IDENTITY) return outer;
	const out = [];
	for (let row = 0; row < 3; row++) {
		const [x, y, z] = [
			inner[row * 3],
			inner[row * 3 + 1],
			inner[row * 3 + 2]
		];
		for (let k = 0; k < 3; k++) out.push(x * outer[k] + y * outer[3 + k] + z * outer[6 + k]);
	}
	out.push(...apply(outer, inner[9], inner[10], inner[11]));
	return out;
}
/** Quaternion (x, y, z, w), posição e escala como matriz. */
function fromQuaternion([x, y, z, w], position, scale = [
	1,
	1,
	1
]) {
	const [a, b, c, d] = [
		x,
		y,
		z,
		w
	];
	return [...[
		1 - 2 * (b * b + c * c),
		2 * (a * b + c * d),
		2 * (a * c - b * d),
		2 * (a * b - c * d),
		1 - 2 * (a * a + c * c),
		2 * (b * c + a * d),
		2 * (a * c + b * d),
		2 * (b * c - a * d),
		1 - 2 * (a * a + b * b)
	].map((v, i) => v * scale[Math.floor(i / 3)]), ...position];
}

//#endregion
//#region geo/bounds.ts
const TYPE = {
	sphere: 0,
	capsule: 1,
	box: 3,
	geometry: 4,
	bvh: 8,
	composite: 10,
	disc: 12,
	cylinder: 13
};
/** Lê o conjunto de colisões (phBound) em `at` e os filhos dele. */
function readBounds(rsc, at, transform, emit) {
	switch (rsc.u8(at + 16)) {
		case TYPE.composite: return composite(rsc, at, transform, emit);
		case TYPE.geometry:
		case TYPE.bvh: return geometry(rsc, at, transform, emit);
		case TYPE.sphere:
		case TYPE.capsule:
		case TYPE.box:
		case TYPE.disc:
		case TYPE.cylinder: return box(rsc.vec3(at + 48), rsc.vec3(at + 32), transform, emit);
	}
}
function composite(rsc, at, transform, emit) {
	const children = rsc.pointer(at + 112);
	const matrices = rsc.pointer(at + 120);
	if (children === void 0) return;
	for (let i = 0; i < rsc.u16(at + 160); i++) {
		const child = rsc.pointer(children + i * 8);
		if (child === void 0) continue;
		let local = IDENTITY;
		if (matrices !== void 0) {
			const m = matrices + i * 64;
			local = [
				0,
				16,
				32,
				48
			].flatMap((row) => rsc.vec3(m + row));
		}
		readBounds(rsc, child, compose(transform, local), emit);
	}
}
function geometry(rsc, at, transform, emit) {
	const polygons = rsc.pointer(at + 136);
	const vertices = rsc.pointer(at + 176);
	if (polygons === void 0 || vertices === void 0) return;
	const quantum = rsc.vec3(at + 144);
	const center = rsc.vec3(at + 160);
	const vertexCount = rsc.u32(at + 208);
	const points = new Array(vertexCount);
	for (let i = 0; i < vertexCount; i++) {
		const v = vertices + i * 6;
		points[i] = apply(transform, rsc.i16(v) * quantum[0] + center[0], rsc.i16(v + 2) * quantum[1] + center[1], rsc.i16(v + 4) * quantum[2] + center[2]);
	}
	const point = (at) => points[rsc.u16(at) & 32767];
	for (let i = 0; i < rsc.u32(at + 212); i++) {
		const p = polygons + i * 16;
		const type = rsc.u8(p) & 7;
		if (type === 0) {
			const [a, b, c] = [
				point(p + 4),
				point(p + 6),
				point(p + 8)
			];
			if (a && b && c) emit(a, b, c);
		} else if (type === 1) {
			const c = point(p + 2);
			if (c) around(c, c, rsc.f32(p + 4), emit);
		} else if (type === 2 || type === 4) {
			const [a, b] = [point(p + 2), point(p + 8)];
			if (a && b) around(a, b, rsc.f32(p + 4), emit);
		} else if (type === 3) {
			const corners = [
				point(p + 4),
				point(p + 6),
				point(p + 8),
				point(p + 10)
			];
			if (corners.every((v) => v !== void 0)) diagonalBox(corners, emit);
		}
	}
}
/** A caixa alinhada aos eixos em volta de um segmento com raio. */
function around(a, b, radius, emit) {
	box(a.map((v, i) => Math.min(v, b[i]) - radius), a.map((v, i) => Math.max(v, b[i]) + radius), IDENTITY, emit);
}
/** As 12 faces de uma caixa pelos 8 cantos: o bit 0 do índice é o eixo 1, o bit 1 o 2, o bit 2 o 3. */
const FACES = [
	[
		0,
		1,
		3
	],
	[
		0,
		3,
		2
	],
	[
		4,
		6,
		7
	],
	[
		4,
		7,
		5
	],
	[
		0,
		4,
		5
	],
	[
		0,
		5,
		1
	],
	[
		2,
		3,
		7
	],
	[
		2,
		7,
		6
	],
	[
		0,
		2,
		6
	],
	[
		0,
		6,
		4
	],
	[
		1,
		5,
		7
	],
	[
		1,
		7,
		3
	]
];
function faces(corners, emit) {
	for (const [a, b, c] of FACES) emit(corners[a], corners[b], corners[c]);
}
function box(min, max, transform, emit) {
	faces(Array.from({ length: 8 }, (_, i) => apply(transform, i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2])), emit);
}
/** Caixa gravada por 4 cantos não vizinhos (um tetraedro inscrito): o centro é a média deles. */
function diagonalBox([a, b, c, d], emit) {
	const mid = (p, q) => [
		(p[0] + q[0]) / 2,
		(p[1] + q[1]) / 2,
		(p[2] + q[2]) / 2
	];
	const center = mid(mid(a, b), mid(c, d));
	const axes = [
		mid(a, b),
		mid(a, c),
		mid(a, d)
	].map((m) => m.map((v, i) => v - center[i]));
	faces(Array.from({ length: 8 }, (_, i) => center.map((v, k) => axes.reduce((sum, axis, n) => sum + (i & 1 << n ? axis[k] : -axis[k]), v))), emit);
}
/** Colisões de um .ybn. */
function readYbn(bytes, emit) {
	readBounds(new Rsc(bytes), 0, IDENTITY, emit);
}
/** Colisão embutida num .ydr, em coordenadas do modelo. Muitos mapas só têm essa. */
function readYdr(bytes, emit) {
	const rsc = new Rsc(bytes);
	const bound = rsc.pointer(200);
	if (bound !== void 0) readBounds(rsc, bound, IDENTITY, emit);
}

//#endregion
//#region geo/collision.ts
/** Lado das células da grade, em metros. */
const CELL$1 = 2;
/** Uma face menos inclinada que isto (componente z da normal) é chão; as outras são parede ou teto. */
const WALKABLE$1 = .6;
/** `triangles`: 9 números por triângulo. */
function extentOf(triangles) {
	const min = [
		Infinity,
		Infinity,
		Infinity
	];
	const max = [
		-Infinity,
		-Infinity,
		-Infinity
	];
	for (let i = 0; i < triangles.length; i++) {
		const axis = i % 3;
		const v = triangles[i];
		if (v < min[axis]) min[axis] = v;
		if (v > max[axis]) max[axis] = v;
	}
	return {
		min,
		max,
		count: triangles.length / 9
	};
}
/** A colisão de um arquivo de mapa. Só os limites ficam na memória; os triângulos são lidos quando alguém chega perto. */
var Piece = class {
	min;
	max;
	/** Quando foi visitada pela última vez. */
	used = 0;
	#read;
	#grid;
	/** `read` lê os triângulos, em coordenadas do mundo. */
	constructor({ min, max }, read) {
		this.min = min;
		this.max = max;
		this.#read = read;
	}
	/** Bytes que os triângulos ocupam agora; zero se não estão na memória. */
	get bytes() {
		return this.#grid?.bytes ?? 0;
	}
	load() {
		this.used = performance.now();
		this.#grid ??= new Grid(cellsOf(this.#read(), this.min, this.max), this.min);
	}
	/** Recebe o que outra thread leu; se alguém já precisou da colisão antes, vale a que está aqui. */
	adopt(cells) {
		this.used = performance.now();
		this.#grid ??= new Grid(cells, this.min);
	}
	drop() {
		this.#grid = void 0;
	}
	overlaps(minX, minY, maxX, maxY) {
		return minX <= this.max[0] && maxX >= this.min[0] && minY <= this.max[1] && maxY >= this.min[1];
	}
	/** Visita uma vez cada triângulo (a lista e o índice nela) das células que tocam o retângulo. */
	within(minX, minY, maxX, maxY, visit) {
		this.load();
		this.#grid.within(minX, minY, maxX, maxY, visit);
	}
	/** O mesmo com as células em que a reta de `from` a `from + d` passa, do começo dela até a fração que `visit` devolver. */
	along(from, d, visit) {
		this.load();
		this.#grid.along(from, d, visit);
	}
};
const cellOf = (value, min, count) => Math.max(0, Math.min(count - 1, Math.floor((value - min) / CELL$1)));
function cellsOf(triangles, min, max) {
	const [columns, rows] = [Math.floor((max[0] - min[0]) / CELL$1) + 1, Math.floor((max[1] - min[1]) / CELL$1) + 1];
	const eachCell = (visit) => {
		const t = triangles;
		for (let i = 0; i < t.length; i += 9) {
			const x0 = cellOf(Math.min(t[i], t[i + 3], t[i + 6]), min[0], columns);
			const x1 = cellOf(Math.max(t[i], t[i + 3], t[i + 6]), min[0], columns);
			const y0 = cellOf(Math.min(t[i + 1], t[i + 4], t[i + 7]), min[1], rows);
			const y1 = cellOf(Math.max(t[i + 1], t[i + 4], t[i + 7]), min[1], rows);
			for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) visit(y * columns + x, i);
		}
	};
	const starts = new Uint32Array(columns * rows + 1);
	eachCell((cell) => starts[cell + 1]++);
	for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1];
	const items = new Uint32Array(starts[starts.length - 1]);
	const next = starts.slice();
	eachCell((cell, triangle) => {
		items[next[cell]++] = triangle;
	});
	return {
		triangles,
		columns,
		rows,
		starts,
		items
	};
}
var Grid = class {
	#cells;
	#min;
	/** Marca de visita por triângulo, para não testar duas vezes o que está em várias células. */
	#seen;
	#visit = 0;
	constructor(cells, min) {
		this.#cells = cells;
		this.#min = min;
		this.#seen = new Uint32Array(cells.triangles.length / 9);
	}
	get bytes() {
		const { triangles, starts, items } = this.#cells;
		return triangles.byteLength + this.#seen.byteLength + starts.byteLength + items.byteLength;
	}
	within(minX, minY, maxX, maxY, visit) {
		const mark = ++this.#visit;
		const { triangles, columns, rows, starts, items } = this.#cells;
		const [x, y] = this.#min;
		const [x0, x1, y0, y1] = [
			cellOf(minX, x, columns),
			cellOf(maxX, x, columns),
			cellOf(minY, y, rows),
			cellOf(maxY, y, rows)
		];
		for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
			const cell = y * columns + x;
			for (let k = starts[cell]; k < starts[cell + 1]; k++) {
				const i = items[k];
				if (this.#seen[i / 9] === mark) continue;
				this.#seen[i / 9] = mark;
				visit(triangles, i);
			}
		}
	}
	along(from, d, visit) {
		const mark = ++this.#visit;
		const { triangles, columns, rows, starts, items } = this.#cells;
		const [x, y] = this.#min;
		const [first, last] = [cellOf(from[0], x, columns), cellOf(from[0] + d[0], x, columns)];
		const step = first <= last ? 1 : -1;
		let until = 1;
		for (let column = first; column !== last + step; column += step) {
			const [enter, leave] = clip(from[0], d[0], x + column * CELL$1, x + (column + 1) * CELL$1);
			if (enter > leave) continue;
			if (enter > until) return;
			const [a, b] = [from[1] + d[1] * enter, from[1] + d[1] * leave];
			const [low, high] = [cellOf(Math.min(a, b) - .01, y, rows), cellOf(Math.max(a, b) + .01, y, rows)];
			for (let row = low; row <= high; row++) {
				const cell = row * columns + column;
				for (let k = starts[cell]; k < starts[cell + 1]; k++) {
					const i = items[k];
					if (this.#seen[i / 9] === mark) continue;
					this.#seen[i / 9] = mark;
					until = visit(triangles, i);
				}
			}
		}
	}
};
/** Que fração de uma reta fica entre `low` e `high` num dos eixos; de `enter` > `leave`, nenhuma. */
function clip(from, d, low, high) {
	if (d === 0) return from < low || from > high ? [1, 0] : [0, 1];
	const [a, b] = [(low - from) / d, (high - from) / d];
	return [Math.max(0, Math.min(a, b)), Math.min(1, Math.max(a, b))];
}
/** Normal do triângulo `i` pela ordem dos vértices, que no jogo aponta para fora do sólido; nula se ele não tem área. */
function facingOf(t, i) {
	const [ax, ay, az] = [
		t[i + 3] - t[i],
		t[i + 4] - t[i + 1],
		t[i + 5] - t[i + 2]
	];
	const [bx, by, bz] = [
		t[i + 6] - t[i],
		t[i + 7] - t[i + 1],
		t[i + 8] - t[i + 2]
	];
	const n = [
		ay * bz - az * by,
		az * bx - ax * bz,
		ax * by - ay * bx
	];
	const length = Math.hypot(...n);
	return length === 0 ? [
		0,
		0,
		0
	] : [
		n[0] / length,
		n[1] / length,
		n[2] / length
	];
}
/** A mesma normal, sempre com z para cima. */
function normalOf(t, i) {
	const n = facingOf(t, i);
	return n[2] < 0 ? [
		-n[0],
		-n[1],
		-n[2]
	] : n;
}
/** Altura do triângulo `i` em (x, y), se ele passa por ali visto de cima. */
function heightAt(t, i, x, y) {
	const [x0, y0, x1, y1, x2, y2] = [
		t[i],
		t[i + 1],
		t[i + 3],
		t[i + 4],
		t[i + 6],
		t[i + 7]
	];
	if (x < x0 && x < x1 && x < x2 || x > x0 && x > x1 && x > x2) return void 0;
	if (y < y0 && y < y1 && y < y2 || y > y0 && y > y1 && y > y2) return void 0;
	const d = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
	if (Math.abs(d) < 1e-9) return void 0;
	const a = ((y1 - y2) * (x - x2) + (x2 - x1) * (y - y2)) / d;
	const b = ((y2 - y0) * (x - x2) + (x0 - x2) * (y - y2)) / d;
	const c = 1 - a - b;
	if (a < -1e-5 || b < -1e-5 || c < -1e-5) return void 0;
	return a * t[i + 2] + b * t[i + 5] + c * t[i + 8];
}
/** Distância (em unidades de `d`) até o triângulo `i` pelo raio `o + s * d`, dos dois lados dele. */
function rayTriangle(t, i, o, d) {
	const [e1x, e1y, e1z] = [
		t[i + 3] - t[i],
		t[i + 4] - t[i + 1],
		t[i + 5] - t[i + 2]
	];
	const [e2x, e2y, e2z] = [
		t[i + 6] - t[i],
		t[i + 7] - t[i + 1],
		t[i + 8] - t[i + 2]
	];
	const [px, py, pz] = [
		d[1] * e2z - d[2] * e2y,
		d[2] * e2x - d[0] * e2z,
		d[0] * e2y - d[1] * e2x
	];
	const det = e1x * px + e1y * py + e1z * pz;
	if (Math.abs(det) < 1e-10) return void 0;
	const [sx, sy, sz] = [
		o[0] - t[i],
		o[1] - t[i + 1],
		o[2] - t[i + 2]
	];
	const u = (sx * px + sy * py + sz * pz) / det;
	if (u < 0 || u > 1) return void 0;
	const [qx, qy, qz] = [
		sy * e1z - sz * e1y,
		sz * e1x - sx * e1z,
		sx * e1y - sy * e1x
	];
	const v = (d[0] * qx + d[1] * qy + d[2] * qz) / det;
	if (v < 0 || u + v > 1) return void 0;
	return (e2x * qx + e2y * qy + e2z * qz) / det;
}
/** Ponto do triângulo `i` mais perto de `p` (Ericson, Real-Time Collision Detection, 5.1.5). */
function closestPoint(t, i, p) {
	const a = [
		t[i],
		t[i + 1],
		t[i + 2]
	];
	const ab = [
		t[i + 3] - a[0],
		t[i + 4] - a[1],
		t[i + 5] - a[2]
	];
	const ac = [
		t[i + 6] - a[0],
		t[i + 7] - a[1],
		t[i + 8] - a[2]
	];
	const at = (v, w) => [
		a[0] + ab[0] * v + ac[0] * w,
		a[1] + ab[1] * v + ac[1] * w,
		a[2] + ab[2] * v + ac[2] * w
	];
	const ap = [
		p[0] - a[0],
		p[1] - a[1],
		p[2] - a[2]
	];
	const [d1, d2] = [dot(ab, ap), dot(ac, ap)];
	if (d1 <= 0 && d2 <= 0) return at(0, 0);
	const bp = [
		ap[0] - ab[0],
		ap[1] - ab[1],
		ap[2] - ab[2]
	];
	const [d3, d4] = [dot(ab, bp), dot(ac, bp)];
	if (d3 >= 0 && d4 <= d3) return at(1, 0);
	const vc = d1 * d4 - d3 * d2;
	if (vc <= 0 && d1 >= 0 && d3 <= 0) return at(d1 / (d1 - d3), 0);
	const cp = [
		ap[0] - ac[0],
		ap[1] - ac[1],
		ap[2] - ac[2]
	];
	const [d5, d6] = [dot(ab, cp), dot(ac, cp)];
	if (d6 >= 0 && d5 <= d6) return at(0, 1);
	const vb = d5 * d2 - d1 * d6;
	if (vb <= 0 && d2 >= 0 && d6 <= 0) return at(0, d2 / (d2 - d6));
	const va = d3 * d6 - d5 * d4;
	if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
		const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
		return at(1 - w, w);
	}
	const sum = va + vb + vc;
	return sum === 0 ? at(0, 0) : at(vb / sum, vc / sum);
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

//#endregion
//#region geo/meta.ts
/** Hash de nome do RAGE (joaat): o de assets, em minúsculas. */
const joaat = (text) => hashOf(text.toLowerCase());
/** O mesmo, com as maiúsculas: o dos nomes de estrutura. */
function hashOf(text) {
	let hash = 0;
	for (const byte of Buffer.from(text)) {
		hash = hash + byte >>> 0;
		hash = hash + (hash << 10) >>> 0;
		hash = (hash ^ hash >>> 6) >>> 0;
	}
	hash = hash + (hash << 3) >>> 0;
	hash = (hash ^ hash >>> 11) >>> 0;
	return hash + (hash << 15) >>> 0;
}
const MLO = hashOf("CMloInstanceDef");
const INTERIOR = hashOf("CMloArchetypeDef");
/** A estrutura na raiz de um META (versão 2) e como seguir os ponteiros dela, ou undefined num vazio. */
function metaOf(rsc) {
	const blocks = rsc.pointer(48);
	const count = rsc.u16(76);
	if (blocks === void 0 || count === 0) return void 0;
	const block = (n) => {
		const at = blocks + (n - 1) * 16;
		const data = n >= 1 && n <= count ? rsc.pointer(at + 8) : void 0;
		return data === void 0 ? void 0 : {
			name: rsc.u32(at),
			at: data
		};
	};
	const root = block(rsc.u32(28));
	if (root === void 0) return void 0;
	const resolve = (at) => {
		const pointer = rsc.u32(at);
		const found = block(pointer & 4095);
		return found === void 0 ? void 0 : {
			name: found.name,
			at: found.at + (pointer >>> 12)
		};
	};
	return {
		root: root.at,
		resolve
	};
}
/** As estruturas de uma lista de ponteiros gravada em `at`. */
function* listed(rsc, at, resolve) {
	const list = resolve(at);
	if (list === void 0) return;
	for (let i = 0; i < rsc.u16(at + 8); i++) {
		const item = resolve(list.at + i * 8);
		if (item !== void 0) yield item;
	}
}
/** Os níveis de detalhe em que uma peça é a de perto: DEPTH_HD e ORPHANHD. */
const CLOSE = /* @__PURE__ */ new Set([0, 5]);
/** Entidades de um .ymap: um recurso META cuja raiz é um CMapData. */
function readYmap(rsc) {
	const meta = metaOf(rsc);
	return meta === void 0 ? [] : entitiesOf(rsc, meta.root + 96, meta.resolve);
}
function entitiesOf(rsc, list, resolve) {
	return [...listed(rsc, list, resolve)].map(({ name, at }) => {
		const mlo = name === MLO;
		const [x, y, z, w] = [
			rsc.f32(at + 48),
			rsc.f32(at + 52),
			rsc.f32(at + 56),
			rsc.f32(at + 60)
		];
		const sets = mlo ? resolve(at + 136) : void 0;
		return {
			archetype: rsc.u32(at + 8),
			position: rsc.vec3(at + 32),
			rotation: mlo ? [
				x,
				y,
				z,
				w
			] : [
				-x,
				-y,
				-z,
				w
			],
			scaleXY: rsc.f32(at + 64),
			scaleZ: rsc.f32(at + 68),
			mlo,
			reach: rsc.f32(at + 76),
			distant: !CLOSE.has(rsc.u32(at + 84)),
			sets: sets === void 0 ? [] : Array.from({ length: rsc.u16(at + 144) }, (_, i) => rsc.u32(sets.at + i * 4))
		};
	});
}
/** Modelos de um .ytyp: um recurso META cuja raiz é um CMapTypes. */
function readYtyp(rsc) {
	const meta = metaOf(rsc);
	if (meta === void 0) return [];
	return [...listed(rsc, meta.root + 24, meta.resolve)].map(({ name, at }) => ({
		name: rsc.u32(at + 88),
		min: rsc.vec3(at + 32),
		max: rsc.vec3(at + 48),
		textures: rsc.u32(at + 92),
		dictionary: rsc.u32(at + 100),
		reach: rsc.f32(at + 8),
		inside: name === INTERIOR ? insideOf(rsc, at, meta.resolve) : void 0
	}));
}
function insideOf(rsc, at, resolve) {
	const list = resolve(at + 200);
	const sets = list === void 0 ? [] : Array.from({ length: rsc.u16(at + 208) }, (_, i) => list.at + i * 48);
	return {
		always: entitiesOf(rsc, at + 152, resolve),
		sets: new Map(sets.map((set) => [rsc.u32(set + 8), entitiesOf(rsc, set + 32, resolve)]))
	};
}

//#endregion
//#region geo/drawable.ts
/** Onde está o modelo num arquivo: o único de um .ydr ou de um .yft, ou o de nome `name` num .ydd. */
function drawableIn(rsc, extension, name) {
	if (extension === "ydr") return 0;
	if (extension === "yft") return rsc.pointer(48);
	const [hashes, list] = [rsc.pointer(32), rsc.pointer(48)];
	if (hashes === void 0 || list === void 0) return void 0;
	for (let i = 0; i < rsc.u16(40); i++) if (rsc.u32(hashes + i * 4) === name) return rsc.pointer(list + i * 8);
}
/** Os cantos da caixa do modelo em `at`. */
const cornersOf = (rsc, at) => [rsc.vec3(at + 48), rsc.vec3(at + 64)];
const DIFFUSE = joaat("DiffuseSampler");

//#endregion
//#region geo/map.ts
/** Raio e alturas (acima do chão) das esferas que fazem o corpo do ped. */
const BODY_RADIUS = .3;
const BODY$1 = [
	.65,
	1.1,
	1.55
];
/** O que o ped sobe sem pular, e quanto pode descer num passo sem cair. */
const STEP$1 = .55;
const PIECE = 17;
/** A CDS de um ped fica a 1 m do chão e a de um script costuma ser a do próprio chão: as duas valem, com folga. */
const ABOVE = 1.3;
const BELOW = .3;
/** Acima disto, o mapa base pode ter outro chão no meio do caminho. */
const MAX_AIR = 10;
/** Até onde se procura parede e teto em volta de uma coordenada. */
const SIGHT = 60;
/** Quanto de colisão fica na memória, em bytes, e por quantos ms o que alguém usou não sai mesmo acima disso. */
const [ROOM, KEPT] = [33554432, 1e4];
/** A quantos metros de alguém a colisão já é lida, antes de os pés dele precisarem dela. */
const AHEAD = 60;
/** Até quantos metros uma peça de mapa aparece, por maior que o mapa a queira: é o que cabe na memória de uma tela. */
const FARTHEST = 150;
/** Quantas peças vão de uma vez para uma tela, das mais perto. */
const MOST = 1500;
/** Distância máxima de um caminho a pé, em metros. */
const MAX_PATH = 2e3;
/** Lê os mapas das pastas de resources dadas (nome e caminho no disco). */
function indexMap(resources, root) {
	const started = performance.now();
	const sources = [];
	const blind = [];
	const files = [];
	const unreadable = {};
	const bounds = /* @__PURE__ */ new Map();
	const models = /* @__PURE__ */ new Map();
	const drawables = /* @__PURE__ */ new Map();
	const archetypes = /* @__PURE__ */ new Map();
	const entities = [];
	const seen = /* @__PURE__ */ new Set();
	const attempt = (asset, read) => {
		try {
			read();
			seen.add(joaat(asset.name));
		} catch (error) {
			const reason = error instanceof UnreadableResource ? error.message : "formato inesperado";
			(unreadable[reason] ??= []).push(asset.path);
		}
	};
	for (const resource of resources) for (const asset of streamed(resource, root)) {
		const name = joaat(asset.name);
		if (asset.extension === "ybn") bounds.set(name, asset);
		else if (asset.extension === "ymap") attempt(asset, () => entities.push(...readYmap(new Rsc(readFileSync(asset.file))).map((entity) => ({
			...entity,
			resource: asset.resource
		}))));
		else if (asset.extension === "ytyp") attempt(asset, () => readYtyp(new Rsc(readFileSync(asset.file))).forEach((archetype) => archetypes.set(archetype.name, archetype)));
		else {
			if (asset.extension === "ydr") models.set(name, asset);
			if (asset.extension === "ydr" || !drawables.has(name)) drawables.set(name, asset);
		}
	}
	const place = (asset, transforms) => attempt(asset, () => {
		const { file } = asset;
		const model = asset.extension === "ydr";
		const local = trianglesOf({
			file,
			model,
			transform: void 0
		});
		if (local.length === 0) return;
		for (const transform of transforms) {
			const extent = extentOf(transform === void 0 ? local : moved(local, transform));
			sources.push({
				file,
				model,
				transform,
				dressed: model ? built.boxes.has(joaat(asset.name)) : covers(asset.resource, extent),
				...extent
			});
		}
		files.push({
			path: asset.path,
			resource: asset.resource,
			pieces: transforms.length,
			triangles: local.length / 9
		});
	});
	const { built, covers } = build(entities, drawables, archetypes);
	const placed = /* @__PURE__ */ new Map();
	for (const entity of entities) {
		const list = placed.get(entity.archetype);
		if (list === void 0) placed.set(entity.archetype, [entity]);
		else list.push(entity);
	}
	for (const [name, asset] of bounds) {
		const interiors = placed.get(name)?.filter((entity) => entity.mlo) ?? [];
		place(asset, interiors.length > 0 ? interiors.map(transformOf) : [void 0]);
	}
	for (const [name, asset] of models) {
		const uses = placed.get(name)?.filter((entity) => !entity.mlo) ?? [];
		if (uses.length > 0 && !bounds.has(name)) place(asset, uses.map(transformOf));
	}
	for (const { archetype, mlo, position } of entities) {
		if (seen.has(archetype) || !(mlo || models.has(archetype))) continue;
		blind.push({
			x: position[0],
			y: position[1],
			radius: mlo ? 40 : 4
		});
	}
	return {
		sources,
		blind,
		built,
		report: {
			files,
			unreadable,
			triangles: sources.reduce((sum, { count }) => sum + count, 0),
			ms: Math.round(performance.now() - started)
		}
	};
}
/** As peças com um modelo que dá para ler, as dos interiores também, e quem diz se elas cobrem um lugar. */
function build(entities, drawables, archetypes) {
	const boxes = /* @__PURE__ */ new Map();
	const missing = /* @__PURE__ */ new Set();
	const boxOf = (name) => {
		if (missing.has(name)) return void 0;
		let box = boxes.get(name);
		if (box === void 0) {
			const archetype = archetypes.get(name);
			const asset = drawables.get(name) ?? drawables.get(archetype?.dictionary ?? 0);
			box = asset && boxIn(asset, name, archetype);
			if (box === void 0) missing.add(name);
			else boxes.set(name, box);
		}
		return box;
	};
	const models = [];
	const pieces = [];
	/** Os retângulos vistos de cima que as peças de cada resource ocupam. */
	const areas = /* @__PURE__ */ new Map();
	const put = (entity, resource, parent) => {
		const own = transformOf(entity);
		const transform = parent === void 0 ? own : compose(parent, own);
		const inside = archetypes.get(entity.archetype)?.inside;
		if (inside !== void 0 && parent === void 0) {
			for (const piece of [...inside.always, ...entity.sets.flatMap((set) => inside.sets.get(set) ?? [])]) put(piece, resource, transform);
			return;
		}
		const box = entity.distant ? void 0 : boxOf(entity.archetype);
		if (box === void 0) return;
		const middle = apply(transform, (box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2);
		const scale = Math.max(...[
			0,
			3,
			6
		].map((k) => Math.hypot(transform[k], transform[k + 1], transform[k + 2])));
		const radius = Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]) / 2 * scale;
		const reach = entity.reach > 0 ? entity.reach : archetypes.get(entity.archetype)?.reach ?? 0;
		models.push(entity.archetype);
		pieces.push(...transform, ...middle, radius, Math.min(FARTHEST, reach > 0 ? reach : FARTHEST));
		const corners = [0, 3].flatMap((a) => [1, 4].flatMap((b) => [2, 5].map((c) => apply(transform, box[a], box[b], box[c]))));
		const [xs, ys] = [0, 1].map((axis) => corners.map((corner) => corner[axis]));
		let list = areas.get(resource);
		if (list === void 0) areas.set(resource, list = []);
		list.push([
			Math.min(...xs),
			Math.min(...ys),
			Math.max(...xs),
			Math.max(...ys)
		]);
	};
	for (const entity of entities) put(entity, entity.resource, void 0);
	/** Se as peças da resource ocupam ao menos metade de um lugar: um poste sozinho não faz as vezes do chão em que está. */
	const covers = (resource, { min, max }) => {
		const overlap = (from, to, low, high) => Math.max(0, Math.min(to, high) - Math.max(from, low));
		let covered = 0;
		for (const [x0, y0, x1, y1] of areas.get(resource) ?? []) covered += overlap(x0, x1, min[0], max[0]) * overlap(y0, y1, min[1], max[1]);
		return covered > (max[0] - min[0]) * (max[1] - min[1]) / 2;
	};
	return {
		built: {
			models: Uint32Array.from(models),
			pieces: Float32Array.from(pieces),
			boxes
		},
		covers
	};
}
/** A caixa de um modelo: a que o .ytyp diz, se o arquivo é um que dá para abrir, ou a que está nele. */
function boxIn({ file, extension }, name, archetype) {
	try {
		const corners = () => {
			const rsc = new Rsc(readFileSync(file));
			const at = drawableIn(rsc, extension, name);
			return at === void 0 ? [] : cornersOf(rsc, at).flat();
		};
		const box = archetype === void 0 ? corners() : readable(file) ? [...archetype.min, ...archetype.max] : [];
		return box.length === 6 && box.every(Number.isFinite) && [
			0,
			1,
			2
		].every((axis) => box[axis] <= box[axis + 3]) ? box : void 0;
	} catch {
		return;
	}
}
/** Se um arquivo não está criptografado nem é um ponteiro do Git LFS, pelo começo dele. */
function readable(file) {
	const start = Buffer.alloc(4);
	const opened = openSync(file, "r");
	try {
		readSync(opened, start, 0, 4, 0);
	} finally {
		closeSync(opened);
	}
	return start.toString("latin1") === "RSC7";
}
/** Os triângulos de um pedaço, lidos do arquivo e postos no lugar. */
function trianglesOf({ file, model, transform }) {
	const read = model ? readYdr : readYbn;
	const local = collect((emit) => read(readFileSync(file), emit));
	return transform === void 0 ? local : moved(local, transform);
}
/** Os mesmos triângulos, ou nenhum se o arquivo foi apagado ou trocado no meio do teste: dali em diante não há nada ali. */
function present(source) {
	try {
		return trianglesOf(source);
	} catch {
		return /* @__PURE__ */ new Float32Array();
	}
}
/** A colisão de um pedaço, pronta para GameMap.approach. */
const readCells = (source) => cellsOf(present(source), source.min, source.max);
/** Lado dos quadrados em que as peças são procuradas, em metros, e quantos cabem numa coluna do mundo. */
const [BLOCK$1, SPREAD] = [64, 65536];
const blockOf = (value) => Math.floor(value / BLOCK$1);
/** O mapa que as resources trazem na pasta stream: colisão, chão e linha de visão. O mapa base do GTA não faz parte. */
var GameMap = class {
	#pieces = [];
	/** As peças de cada quadrado de `BLOCK` metros: um raio não passa por todas as da cidade. */
	#blocks = /* @__PURE__ */ new Map();
	/** De onde sai cada peça que indexMap leu. */
	#sources = /* @__PURE__ */ new Map();
	/** As que outra thread está lendo. */
	#coming = /* @__PURE__ */ new Set();
	/** Onde há um mapa que não deu para ler, e o raio em volta em que nada se sabe. */
	#blind = [];
	#built;
	/** Quantas vezes os mapas já foram lidos: quem desenha o que havia neles precisa saber que mudou. */
	stamp = 0;
	report = {
		files: [],
		unreadable: {},
		triangles: 0,
		ms: 0
	};
	get empty() {
		return this.#pieces.length === 0;
	}
	/** Quantos arquivos de mapa não deram para ler, por motivo. */
	get unreadable() {
		return Object.fromEntries(Object.entries(this.report.unreadable).map(([reason, files]) => [reason, files.length]));
	}
	/** `read` lê os mesmos triângulos de novo: eles não ficam na memória. */
	add(triangles, read = () => triangles) {
		if (triangles.length > 0) this.#place(new Piece(extentOf(triangles), read));
	}
	#place(piece) {
		this.#pieces.push(piece);
		for (let x = blockOf(piece.min[0]); x <= blockOf(piece.max[0]); x++) for (let y = blockOf(piece.min[1]); y <= blockOf(piece.max[1]); y++) {
			const block = this.#blocks.get(x * SPREAD + y);
			if (block === void 0) this.#blocks.set(x * SPREAD + y, [piece]);
			else block.push(piece);
		}
	}
	/** As peças que tocam um retângulo. */
	#over(minX, minY, maxX, maxY) {
		const [x0, x1, y0, y1] = [
			blockOf(minX),
			blockOf(maxX),
			blockOf(minY),
			blockOf(maxY)
		];
		let found = this.#pieces;
		if (x0 === x1 && y0 === y1) found = this.#blocks.get(x0 * SPREAD + y0) ?? [];
		else if ((x1 - x0 + 1) * (y1 - y0 + 1) <= 16) {
			const each = /* @__PURE__ */ new Set();
			for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (const piece of this.#blocks.get(x * SPREAD + y) ?? []) each.add(piece);
			found = each;
		}
		const touched = [];
		for (const piece of found) if (piece.overlaps(minX, minY, maxX, maxY)) touched.push(piece);
		return touched;
	}
	/** Passa a valer o que indexMap leu, no lugar do que ele tinha lido antes. */
	fill({ sources, blind, built, report }) {
		this.#pieces.length = this.#blind.length = 0;
		this.#blocks.clear();
		this.#sources.clear();
		this.#coming.clear();
		this.#built = built;
		this.stamp++;
		for (const source of sources) {
			const piece = new Piece(source, () => present(source));
			this.#place(piece);
			this.#sources.set(piece, source);
		}
		this.#blind.push(...blind);
		this.report = report;
	}
	/** Alguém chega perto de (x, y): `read` lê noutra thread a colisão dali que ainda não está na memória. */
	approach(x, y, read) {
		for (const [piece, source] of this.#sources) {
			if (!piece.overlaps(x - AHEAD, y - AHEAD, x + AHEAD, y + AHEAD)) continue;
			if (piece.bytes > 0) piece.used = performance.now();
			else if (!this.#coming.has(piece)) {
				this.#coming.add(piece);
				read(source).then((cells) => {
					if (!this.#coming.has(piece)) return;
					piece.adopt(cells);
					this.#makeRoom();
				}).catch(() => {}).finally(() => this.#coming.delete(piece));
			}
		}
	}
	/** O que cortar para a planta em volta de (x, y); sem `whole`, só do que a câmera não mostra com o modelo de verdade. */
	planOrder(x, y, feet, radius, whole) {
		const near = [...this.#sources.values()].filter(({ min, max, dressed }) => (whole || !dressed) && min[0] <= x + radius && max[0] >= x - radius && min[1] <= y + radius && max[1] >= y - radius);
		return {
			at: [
				x,
				y,
				feet
			],
			radius,
			sources: near
		};
	}
	/** As peças de mapa que podem aparecer para quem está a até `margin` metros daqui, das mais perto às mais longe. */
	around(x, y, z, margin) {
		const { models, pieces, boxes } = this.#built ?? {
			models: [],
			pieces: [],
			boxes: /* @__PURE__ */ new Map()
		};
		const found = [];
		for (let i = 0; i < models.length; i++) {
			const at = i * PIECE + 12;
			const far = Math.hypot(pieces[at] - x, pieces[at + 1] - y, pieces[at + 2] - z) - pieces[at + 3];
			if (far < pieces[at + 4] + margin) found.push({
				i,
				far
			});
		}
		const mm = (value) => Math.round(value * 1e3) / 1e3;
		return found.sort((a, b) => a.far - b.far).slice(0, MOST).map(({ i }) => {
			const t = [...pieces.slice(i * PIECE, (i + 1) * PIECE)];
			const [cx, cy, cz, radius, reach] = t.slice(12).map(mm);
			return {
				model: models[i],
				x: mm(t[9]),
				y: mm(t[10]),
				z: mm(t[11]),
				m: [
					0,
					3,
					6,
					1,
					4,
					7,
					2,
					5,
					8
				].map((k) => Math.round(t[k] * 1e5) / 1e5),
				ball: [
					cx,
					cy,
					cz,
					radius
				],
				reach,
				box: boxes.get(models[i]).map(mm)
			};
		});
	}
	#near(x, y, radius, visit) {
		for (const piece of this.#over(x - radius, y - radius, x + radius, y + radius)) this.#within(piece, x - radius, y - radius, x + radius, y + radius, visit);
	}
	#within(piece, minX, minY, maxX, maxY, visit) {
		this.#bring(piece);
		piece.within(minX, minY, maxX, maxY, visit);
	}
	#bring(piece) {
		if (piece.bytes > 0) return;
		piece.load();
		this.#makeRoom();
	}
	/** Tira da memória a colisão de onde ninguém passa há mais tempo. */
	#makeRoom() {
		const loaded = this.#pieces.filter(({ bytes }) => bytes > 0).sort((a, b) => a.used - b.used);
		let bytes = loaded.reduce((sum, piece) => sum + piece.bytes, 0);
		const recent = performance.now() - KEPT;
		for (const piece of loaded) {
			if (bytes <= ROOM || piece.used > recent) return;
			bytes -= piece.bytes;
			piece.drop();
		}
	}
	/** Altura do chão mais alto em (x, y) até `z`, ou undefined se não há nada ali embaixo. */
	ground(x, y, z) {
		let best;
		this.#near(x, y, 0, (t, i) => {
			const height = heightAt(t, i, x, y);
			if (height === void 0 || height > z || best !== void 0 && height <= best) return;
			if (normalOf(t, i)[2] >= .6) best = height;
		});
		return best;
	}
	/** O primeiro ponto do mapa no segmento de `from` a `to`. */
	ray(from, to) {
		const d = [
			to[0] - from[0],
			to[1] - from[1],
			to[2] - from[2]
		];
		let best = 1;
		let hit;
		const low = Math.min(from[2], to[2]);
		const high = Math.max(from[2], to[2]);
		for (const piece of this.#over(Math.min(from[0], to[0]), Math.min(from[1], to[1]), Math.max(from[0], to[0]), Math.max(from[1], to[1]))) {
			const spans = [
				0,
				1,
				2
			].map((axis) => clip(from[axis], d[axis], piece.min[axis] - .01, piece.max[axis] + .01));
			const enter = Math.max(...spans.map(([enter]) => enter));
			if (enter > best || enter > Math.min(...spans.map(([, leave]) => leave))) continue;
			this.#bring(piece);
			piece.along(from, d, (t, i) => {
				if (t[i + 2] < low && t[i + 5] < low && t[i + 8] < low) return best;
				if (t[i + 2] > high && t[i + 5] > high && t[i + 8] > high) return best;
				const s = rayTriangle(t, i, from, d);
				if (s !== void 0 && s >= 0 && s <= best) {
					best = s;
					hit = {
						t,
						i
					};
				}
				return best;
			});
		}
		if (hit === void 0) return void 0;
		const normal = facingOf(hit.t, hit.i);
		const back = normal[0] * d[0] + normal[1] * d[1] + normal[2] * d[2] > 0;
		const away = back ? -1 : 1;
		return {
			point: [
				from[0] + d[0] * best,
				from[1] + d[1] * best,
				from[2] + d[2] * best
			],
			normal: [
				normal[0] * away,
				normal[1] * away,
				normal[2] * away
			],
			distance: Math.hypot(...d) * best,
			back
		};
	}
	/** Se um corpo com os pés em `feet` encosta em alguma parede, móvel ou teto. */
	touches(x, y, feet, radius = .25) {
		let touching = false;
		this.#near(x, y, radius, (t, i) => {
			if (touching) return;
			const [z0, z1, z2] = [
				t[i + 2],
				t[i + 5],
				t[i + 8]
			];
			if (Math.max(z0, z1, z2) < feet + BODY$1[0] - radius || Math.min(z0, z1, z2) > feet + BODY$1[2] + radius) return;
			touching = BODY$1.some((height) => {
				const [px, py, pz] = closestPoint(t, i, [
					x,
					y,
					feet + height
				]);
				return Math.hypot(px - x, py - y, pz - feet - height) < radius;
			});
		});
		return touching;
	}
	/** Se o ponto está dentro de um sólido: olhando em volta, quase tudo o que se vê são faces por trás. */
	#enclosed(x, y, z) {
		let hits = 0;
		let back = 0;
		for (let i = 0; i < 9; i++) {
			const angle = i * Math.PI / 4 + .1;
			const to = i === 8 ? [
				x,
				y,
				z + SIGHT
			] : [
				x + Math.cos(angle) * SIGHT,
				y + Math.sin(angle) * SIGHT,
				z
			];
			const hit = this.ray([
				x,
				y,
				z
			], to);
			if (hit === void 0) continue;
			hits++;
			if (hit.back) back++;
		}
		return hits >= 5 && back / hits >= .8;
	}
	/** Diz se um ped cabe em pé na coordenada. Só conhece o mapa das resources. */
	spot(x, y, z) {
		const ground = this.ground(x, y, z + BELOW);
		const above = ground === void 0 ? Infinity : z - ground;
		const height = ground === void 0 ? {} : {
			ground: round(ground),
			above_ground: round(above)
		};
		if (above > ABOVE) {
			if (this.ray([
				x,
				y,
				z
			], [
				x,
				y,
				z + SIGHT
			])?.back === true) return {
				status: "blocked",
				reason: "below_ground",
				...height
			};
			return above <= MAX_AIR ? {
				status: "blocked",
				reason: "in_air",
				...height
			} : {
				status: "unknown",
				reason: "no_geometry",
				...height
			};
		}
		if (this.touches(x, y, ground)) return {
			status: "blocked",
			reason: "wall",
			...height
		};
		if (this.#enclosed(x, y, ground + BODY$1[1])) return {
			status: "blocked",
			reason: "solid",
			...height
		};
		if (this.#blind.some((hole) => Math.hypot(hole.x - x, hole.y - y) < hole.radius)) return {
			status: "unknown",
			reason: "unreadable_map",
			...height
		};
		return {
			status: "free",
			...height
		};
	}
	/** O lugar livre mais perto de uma coordenada, no chão e com espaço para sair andando. */
	nearest(x, y, z, radius, budget = 1e3) {
		const deadline = performance.now() + budget;
		const SIZE = .5;
		const reach = Math.ceil(radius / SIZE);
		const columns = [];
		for (let i = -reach; i <= reach; i++) for (let j = -reach; j <= reach; j++) {
			const flat = Math.hypot(i, j) * SIZE;
			if (flat <= radius) columns.push([
				flat,
				x + i * SIZE,
				y + j * SIZE
			]);
		}
		columns.sort((a, b) => a[0] - b[0]);
		let best;
		for (const [flat, px, py] of columns) {
			if (performance.now() > deadline || best !== void 0 && flat >= best.distance) break;
			const floors = /* @__PURE__ */ new Set();
			this.#near(px, py, 0, (t, i) => {
				const height = heightAt(t, i, px, py);
				if (height !== void 0 && normalOf(t, i)[2] >= .6) floors.add(height);
			});
			for (const floor of floors) {
				const rise = Math.max(0, z - floor - ABOVE, floor - z - BELOW);
				const distance = Math.hypot(flat, rise);
				if (distance > radius || best !== void 0 && distance >= best.distance) continue;
				if (this.spot(px, py, floor).status === "free" && this.#roomy(px, py, floor)) best = {
					x: round(px),
					y: round(py),
					z: round(floor),
					distance: round(distance)
				};
			}
		}
		return best;
	}
	/** Se dá para sair andando para pelo menos dois lados: em cima de um móvel ou de um muro, não dá. */
	#roomy(x, y, floor) {
		let ways = 0;
		for (const [dx, dy] of [
			[1, 0],
			[-1, 0],
			[0, 1],
			[0, -1]
		]) {
			const { at, falling } = this.walk([
				x,
				y,
				floor
			], x + dx, y + dy);
			const supported = this.ground(at[0], at[1], at[2] + STEP$1);
			if (!falling && supported !== void 0 && supported > at[2] - .55 && Math.hypot(at[0] - x, at[1] - y) > .8) ways++;
		}
		return ways >= 2;
	}
	/** Empurra o corpo de um ped, com os pés em `feet`, para fora das paredes. */
	pushOut(x, y, feet) {
		for (let round = 0; round < 3; round++) {
			let moved = false;
			this.#near(x, y, BODY_RADIUS, (t, i) => {
				const [z0, z1, z2] = [
					t[i + 2],
					t[i + 5],
					t[i + 8]
				];
				if (Math.max(z0, z1, z2) < feet + BODY$1[0] - BODY_RADIUS) return;
				if (Math.min(z0, z1, z2) > feet + BODY$1[2] + BODY_RADIUS) return;
				const [x0, x1, x2] = [
					t[i],
					t[i + 3],
					t[i + 6]
				];
				if (Math.min(x0, x1, x2) > x + BODY_RADIUS || Math.max(x0, x1, x2) < x - BODY_RADIUS) return;
				const [y0, y1, y2] = [
					t[i + 1],
					t[i + 4],
					t[i + 7]
				];
				if (Math.min(y0, y1, y2) > y + BODY_RADIUS || Math.max(y0, y1, y2) < y - BODY_RADIUS) return;
				for (const height of BODY$1) {
					const center = [
						x,
						y,
						feet + height
					];
					const p = closestPoint(t, i, center);
					const [dx, dy, dz] = [
						x - p[0],
						y - p[1],
						center[2] - p[2]
					];
					const flat = Math.hypot(dx, dy);
					const reach = BODY_RADIUS * BODY_RADIUS - dz * dz;
					if (reach <= 0 || flat < 1e-6 || flat * flat >= reach - 1e-6) continue;
					const push = (Math.sqrt(reach) - flat) / flat;
					x += dx * push;
					y += dy * push;
					moved = true;
				}
			});
			if (!moved) break;
		}
		return [x, y];
	}
	/** Anda de `from` (os pés) em direção a (x, y), escorregando nas paredes e seguindo o chão. */
	walk(from, x, y) {
		let [cx, cy, cz] = from;
		const total = Math.hypot(x - cx, y - cy);
		const steps = Math.max(1, Math.ceil(total / (BODY_RADIUS * .8)));
		const [sx, sy] = [(x - cx) / steps, (y - cy) / steps];
		let falling = false;
		for (let i = 0; i < steps; i++) {
			const [nx, ny] = this.pushOut(cx + sx, cy + sy, cz);
			if (BODY$1.some((height) => this.ray([
				cx,
				cy,
				cz + height
			], [
				nx,
				ny,
				cz + height
			]) !== void 0)) break;
			const ground = this.ground(nx, ny, cz + STEP$1);
			[cx, cy] = [nx, ny];
			if (ground === void 0) continue;
			if (ground < cz - .55) {
				falling = true;
				break;
			}
			cz = ground;
		}
		return {
			at: [
				cx,
				cy,
				cz
			],
			falling
		};
	}
	/** Caminho a pé entre dois pontos (os pés), ou até o ponto alcançável mais perto do alvo. */
	path(from, to, budget = 800) {
		const deadline = performance.now() + budget;
		if (!(Math.hypot(to[0] - from[0], to[1] - from[1]) < MAX_PATH)) return [to];
		const straight = this.walk(from, to[0], to[1]);
		if (!straight.falling && Math.hypot(straight.at[0] - to[0], straight.at[1] - to[1]) < .3) return [to];
		const SIZE = .6;
		const key = (p) => `${Math.round((p[0] - from[0]) / SIZE)},${Math.round((p[1] - from[1]) / SIZE)},${Math.round(p[2] / 1.5)}`;
		const left = (p) => Math.hypot(to[0] - p[0], to[1] - p[1]) + Math.abs(to[2] - p[2]) * .5;
		const open = new Heap((node) => node.rank);
		const costs = /* @__PURE__ */ new Map([[key(from), 0]]);
		const stands = /* @__PURE__ */ new Map();
		const stand = (x, y, z) => {
			const id = key([
				x,
				y,
				z
			]);
			if (stands.has(id)) return stands.get(id);
			const ground = this.ground(x, y, z + STEP$1);
			let at;
			if (ground !== void 0) {
				const [px, py] = this.pushOut(x, y, ground);
				if (Math.hypot(px - x, py - y) < .2) at = [
					x,
					y,
					ground
				];
			}
			stands.set(id, at);
			return at;
		};
		const clear = (a, b) => BODY$1.every((height) => this.ray([
			a[0],
			a[1],
			Math.max(a[2], b[2]) + height
		], [
			b[0],
			b[1],
			Math.max(a[2], b[2]) + height
		]) === void 0);
		let best = {
			at: from,
			cost: 0,
			rank: left(from),
			previous: void 0
		};
		open.push(best);
		while (performance.now() < deadline) {
			const node = open.pop();
			if (node === void 0) break;
			if (left(node.at) < left(best.at)) best = node;
			if (left(node.at) < SIZE) break;
			const [column, row] = [Math.round((node.at[0] - from[0]) / SIZE), Math.round((node.at[1] - from[1]) / SIZE)];
			for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
				if (dx === 0 && dy === 0) continue;
				const [x, y] = [from[0] + (column + dx) * SIZE, from[1] + (row + dy) * SIZE];
				const cost = node.cost + Math.hypot(x - node.at[0], y - node.at[1]);
				const at = stand(x, y, node.at[2]);
				if (at === void 0 || at[2] > node.at[2] + .55 || at[2] < node.at[2] - 1.2) continue;
				const id = key(at);
				if (cost >= (costs.get(id) ?? Infinity) || !clear(node.at, at)) continue;
				costs.set(id, cost);
				open.push({
					at,
					cost,
					rank: cost + left(at) * 1.3,
					previous: node
				});
			}
		}
		const points = [];
		for (let node = best; node?.previous !== void 0; node = node.previous) points.unshift(node.at);
		if (left(best.at) < SIZE) points.push(to);
		return points;
	}
};
/** Arquivos de mapa da pasta stream de uma resource. */
function* streamed(resource, root) {
	const visit = function* (directory) {
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const file = join(directory, entry.name);
			if (entry.isDirectory()) {
				yield* visit(file);
				continue;
			}
			const match = /^(.+)\.(ybn|ymap|ytyp|ydr|ydd|yft)$/i.exec(entry.name);
			if (match === null) continue;
			const extension = match[2].toLowerCase();
			yield {
				name: match[1],
				extension,
				file,
				path: relative(root, file).replaceAll("\\", "/"),
				resource: resource.name
			};
		}
	};
	yield* visit(join(resource.path, "stream"));
}
const round = (v) => Math.round(v * 100) / 100;
const transformOf = (entity) => fromQuaternion(entity.rotation, entity.position, [
	entity.scaleXY,
	entity.scaleXY,
	entity.scaleZ
]);
function collect(read) {
	const values = [];
	read((a, b, c) => values.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]));
	return Float32Array.from(values);
}
function moved(triangles, transform) {
	const out = new Float32Array(triangles.length);
	for (let i = 0; i < triangles.length; i += 3) out.set(apply(transform, triangles[i], triangles[i + 1], triangles[i + 2]), i);
	return out;
}
/** Fila de prioridade: o de menor nota sai primeiro. */
var Heap = class {
	#items = [];
	#rank;
	constructor(rank) {
		this.#rank = rank;
	}
	push(item) {
		const items = this.#items;
		let i = items.push(item) - 1;
		while (i > 0) {
			const parent = i - 1 >> 1;
			if (this.#rank(items[parent]) <= this.#rank(item)) break;
			items[i] = items[parent];
			i = parent;
		}
		items[i] = item;
	}
	pop() {
		const items = this.#items;
		const top = items[0];
		const last = items.pop();
		if (last === void 0 || items.length === 0) return top;
		let i = 0;
		for (;;) {
			let child = i * 2 + 1;
			if (child >= items.length) break;
			if (child + 1 < items.length && this.#rank(items[child + 1]) < this.#rank(items[child])) child++;
			if (this.#rank(items[child]) >= this.#rank(last)) break;
			items[i] = items[child];
			i = child;
		}
		items[i] = last;
		return top;
	}
};

//#endregion
//#region enxuto.ts
const CELL = 2;
const WALKABLE = .6;
const R = .3;
const BLOCK = 64;
const STEP = .55;
const BODY = [
	.65,
	1.1,
	1.55
];
const cell = (v, min, n) => {
	const c = Math.floor((v - min) / CELL);
	return c < 0 ? 0 : c >= n ? n - 1 : c;
};
const cp = /* @__PURE__ */ new Float64Array(3);
function closest(t, i, px, py, pz) {
	const ax = t[i], ay = t[i + 1], az = t[i + 2];
	const bx = t[i + 3] - ax, by = t[i + 4] - ay, bz = t[i + 5] - az, cx = t[i + 6] - ax, cy = t[i + 7] - ay, cz = t[i + 8] - az;
	let v = 0, w = 0;
	const apx = px - ax, apy = py - ay, apz = pz - az;
	const d1 = bx * apx + by * apy + bz * apz, d2 = cx * apx + cy * apy + cz * apz;
	done: if (!(d1 <= 0 && d2 <= 0)) {
		const bpx = apx - bx, bpy = apy - by, bpz = apz - bz;
		const d3 = bx * bpx + by * bpy + bz * bpz, d4 = cx * bpx + cy * bpy + cz * bpz;
		if (d3 >= 0 && d4 <= d3) {
			v = 1;
			break done;
		}
		const vc = d1 * d4 - d3 * d2;
		if (vc <= 0 && d1 >= 0 && d3 <= 0) {
			v = d1 / (d1 - d3);
			break done;
		}
		const cpx = apx - cx, cpy = apy - cy, cpz = apz - cz;
		const d5 = bx * cpx + by * cpy + bz * cpz, d6 = cx * cpx + cy * cpy + cz * cpz;
		if (d6 >= 0 && d5 <= d6) {
			w = 1;
			break done;
		}
		const vb = d5 * d2 - d1 * d6;
		if (vb <= 0 && d2 >= 0 && d6 <= 0) {
			w = d2 / (d2 - d6);
			break done;
		}
		const va = d3 * d6 - d5 * d4;
		if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
			w = (d4 - d3) / (d4 - d3 + (d5 - d6));
			v = 1 - w;
			break done;
		}
		const sum = va + vb + vc;
		if (sum !== 0) {
			v = vb / sum;
			w = vc / sum;
		}
	}
	cp[0] = ax + bx * v + cx * w;
	cp[1] = ay + by * v + cy * w;
	cp[2] = az + bz * v + cz * w;
}
var Lean = class {
	pieces = [];
	blocks = /* @__PURE__ */ new Map();
	last = /* @__PURE__ */ new Float64Array(5);
	add({ triangles: t, columns, rows, starts, items }, min, max) {
		const p = {
			x0: min[0],
			y0: min[1],
			z0: min[2],
			x1: max[0],
			y1: max[1],
			z1: max[2],
			t,
			columns,
			rows,
			starts,
			items,
			seen: new Uint32Array(t.length / 9),
			visit: 0
		};
		this.pieces.push(p);
		for (let x = Math.floor(p.x0 / BLOCK); x <= Math.floor(p.x1 / BLOCK); x++) for (let y = Math.floor(p.y0 / BLOCK); y <= Math.floor(p.y1 / BLOCK); y++) {
			const l = this.blocks.get(x * 65536 + y);
			if (l) l.push(p);
			else this.blocks.set(x * 65536 + y, [p]);
		}
	}
	#found = [];
	#over(a, b, c, d) {
		const x0 = Math.floor(a / BLOCK), x1 = Math.floor(c / BLOCK), y0 = Math.floor(b / BLOCK), y1 = Math.floor(d / BLOCK);
		const found = this.#found;
		let n = 0;
		for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
			const list = this.blocks.get(x * 65536 + y);
			if (list === void 0) continue;
			each: for (let k = 0; k < list.length; k++) {
				const p = list[k];
				if (a > p.x1 || c < p.x0 || b > p.y1 || d < p.y0) continue;
				for (let j = 0; j < n; j++) if (found[j] === p) continue each;
				found[n++] = p;
			}
		}
		return n;
	}
	ground(x, y, z) {
		let best = -Infinity;
		const n = this.#over(x, y, x, y);
		for (let k = 0; k < n; k++) {
			const { t, columns, starts, items, x0: px, y0: py, rows } = this.#found[k];
			const c = cell(y, py, rows) * columns + cell(x, px, columns);
			for (let q = starts[c], end = starts[c + 1]; q < end; q++) {
				const i = items[q];
				const x0 = t[i], x1 = t[i + 3], x2 = t[i + 6];
				if (x < x0 && x < x1 && x < x2 || x > x0 && x > x1 && x > x2) continue;
				const y0 = t[i + 1], y1 = t[i + 4], y2 = t[i + 7];
				if (y < y0 && y < y1 && y < y2 || y > y0 && y > y1 && y > y2) continue;
				const d = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
				if (Math.abs(d) < 1e-9) continue;
				const a = ((y1 - y2) * (x - x2) + (x2 - x1) * (y - y2)) / d, b = ((y2 - y0) * (x - x2) + (x0 - x2) * (y - y2)) / d, e = 1 - a - b;
				if (a < -1e-5 || b < -1e-5 || e < -1e-5) continue;
				const z0 = t[i + 2], z1 = t[i + 5], z2 = t[i + 8];
				const h = a * z0 + b * z1 + e * z2;
				if (h > z || h <= best) continue;
				const ax = x1 - x0, ay = y1 - y0, az = z1 - z0, bx = x2 - x0, by = y2 - y0, bz = z2 - z0;
				const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
				const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
				if (l !== 0 && Math.abs(nz) / l >= WALKABLE) best = h;
			}
		}
		return best === -Infinity ? NaN : best;
	}
	/** 0 nada, 1 de frente, 2 por trás; a fração e a normal ficam em `last`. */
	ray(ox, oy, oz, tx, ty, tz) {
		const dx = tx - ox, dy = ty - oy, dz = tz - oz;
		const low = oz < tz ? oz : tz, high = oz < tz ? tz : oz;
		let best = 1, hp, hi = 0;
		const n = this.#over(Math.min(ox, tx), Math.min(oy, ty), Math.max(ox, tx), Math.max(oy, ty));
		for (let k = 0; k < n; k++) {
			const p = this.#found[k];
			let enter = 0, leave = 1;
			if (dx === 0) {
				if (ox < p.x0 - .01 || ox > p.x1 + .01) continue;
			} else {
				const a = (p.x0 - .01 - ox) / dx, b = (p.x1 + .01 - ox) / dx;
				enter = Math.max(enter, Math.min(a, b));
				leave = Math.min(leave, Math.max(a, b));
			}
			if (dy === 0) {
				if (oy < p.y0 - .01 || oy > p.y1 + .01) continue;
			} else {
				const a = (p.y0 - .01 - oy) / dy, b = (p.y1 + .01 - oy) / dy;
				enter = Math.max(enter, Math.min(a, b));
				leave = Math.min(leave, Math.max(a, b));
			}
			if (dz === 0) {
				if (oz < p.z0 - .01 || oz > p.z1 + .01) continue;
			} else {
				const a = (p.z0 - .01 - oz) / dz, b = (p.z1 + .01 - oz) / dz;
				enter = Math.max(enter, Math.min(a, b));
				leave = Math.min(leave, Math.max(a, b));
			}
			if (enter > leave || enter > best) continue;
			const { t, columns, rows, starts, items, seen, x0: px, y0: py } = p;
			const mark = ++p.visit;
			const first = cell(ox, px, columns), last = cell(ox + dx, px, columns), step = first <= last ? 1 : -1;
			for (let col = first; col !== last + step; col += step) {
				let e = 0, l = 1;
				const lo = px + col * CELL, hi2 = lo + CELL;
				if (dx === 0) {
					if (ox < lo || ox > hi2) continue;
				} else {
					const a = (lo - ox) / dx, b = (hi2 - ox) / dx;
					e = Math.max(0, Math.min(a, b));
					l = Math.min(1, Math.max(a, b));
				}
				if (e > l) continue;
				if (e > best) break;
				const a = oy + dy * e, b = oy + dy * l;
				const r1 = cell(Math.max(a, b) + .01, py, rows);
				for (let r = cell(Math.min(a, b) - .01, py, rows); r <= r1; r++) {
					const c = r * columns + col;
					for (let q = starts[c], end = starts[c + 1]; q < end; q++) {
						const i = items[q], id = i / 9;
						if (seen[id] === mark) continue;
						seen[id] = mark;
						const az = t[i + 2], bz = t[i + 5], cz = t[i + 8];
						if (az < low && bz < low && cz < low || az > high && bz > high && cz > high) continue;
						const ax = t[i], ay = t[i + 1];
						const e1x = t[i + 3] - ax, e1y = t[i + 4] - ay, e1z = bz - az, e2x = t[i + 6] - ax, e2y = t[i + 7] - ay, e2z = cz - az;
						const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
						const det = e1x * hx + e1y * hy + e1z * hz;
						if (Math.abs(det) < 1e-10) continue;
						const sx = ox - ax, sy = oy - ay, sz = oz - az;
						const u = (sx * hx + sy * hy + sz * hz) / det;
						if (u < 0 || u > 1) continue;
						const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
						const v = (dx * qx + dy * qy + dz * qz) / det;
						if (v < 0 || u + v > 1) continue;
						const s = (e2x * qx + e2y * qy + e2z * qz) / det;
						if (s >= 0 && s <= best) {
							best = s;
							hp = p;
							hi = i;
						}
					}
				}
			}
		}
		if (hp === void 0) return 0;
		const t = hp.t, i = hi;
		const ax = t[i + 3] - t[i], ay = t[i + 4] - t[i + 1], az = t[i + 5] - t[i + 2], bx = t[i + 6] - t[i], by = t[i + 7] - t[i + 1], bz = t[i + 8] - t[i + 2];
		let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
		const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
		const back = nx * dx + ny * dy + nz * dz > 0, k = back ? -l : l;
		const o = this.last;
		o[0] = best;
		o[1] = nx / k;
		o[2] = ny / k;
		o[3] = nz / k;
		return back ? 2 : 1;
	}
	walk(ox, oy, oz, x, y, out) {
		const total = Math.hypot(x - ox, y - oy), steps = Math.max(1, Math.ceil(total / (R * .8))), sx = (x - ox) / steps, sy = (y - oy) / steps;
		let falling = false;
		for (let s = 0; s < steps; s++) {
			this.#push(ox + sx, oy + sy, oz);
			const nx = this.#px, ny = this.#py;
			if (this.ray(ox, oy, oz + BODY[0], nx, ny, oz + BODY[0]) || this.ray(ox, oy, oz + BODY[1], nx, ny, oz + BODY[1]) || this.ray(ox, oy, oz + BODY[2], nx, ny, oz + BODY[2])) break;
			const g = this.ground(nx, ny, oz + STEP);
			ox = nx;
			oy = ny;
			if (g !== g) continue;
			if (g < oz - STEP) {
				falling = true;
				break;
			}
			oz = g;
		}
		out[0] = ox;
		out[1] = oy;
		out[2] = oz;
		return falling;
	}
	#px = 0;
	#py = 0;
	#push(x, y, feet) {
		const bottom = feet + BODY[0] - R, top = feet + BODY[2] + R;
		for (let round = 0; round < 3; round++) {
			let moved = false;
			const ax = x - R, bx = x + R, ay = y - R, by = y + R;
			const n = this.#over(ax, ay, bx, by);
			for (let k = 0; k < n; k++) {
				const p = this.#found[k], { t, columns, rows, starts, items, seen } = p, mark = ++p.visit;
				const c0 = cell(ax, p.x0, columns), c1 = cell(bx, p.x0, columns), r1 = cell(by, p.y0, rows);
				for (let r = cell(ay, p.y0, rows); r <= r1; r++) for (let c = c0; c <= c1; c++) for (let q = starts[r * columns + c], end = starts[r * columns + c + 1]; q < end; q++) {
					const i = items[q], id = i / 9;
					if (seen[id] === mark) continue;
					seen[id] = mark;
					const z0 = t[i + 2], z1 = t[i + 5], z2 = t[i + 8];
					if (z0 < bottom && z1 < bottom && z2 < bottom || z0 > top && z1 > top && z2 > top) continue;
					const x0 = t[i], x1 = t[i + 3], x2 = t[i + 6];
					if (x0 > x + R && x1 > x + R && x2 > x + R || x0 < x - R && x1 < x - R && x2 < x - R) continue;
					const y0 = t[i + 1], y1 = t[i + 4], y2 = t[i + 7];
					if (y0 > y + R && y1 > y + R && y2 > y + R || y0 < y - R && y1 < y - R && y2 < y - R) continue;
					for (let h = 0; h < 3; h++) {
						const z = feet + BODY[h];
						closest(t, i, x, y, z);
						const dx = x - cp[0], dy = y - cp[1], dz = z - cp[2], flat = Math.sqrt(dx * dx + dy * dy), reach = R * R - dz * dz;
						if (reach <= 0 || flat < 1e-6 || flat * flat >= reach - 1e-6) continue;
						const push = (Math.sqrt(reach) - flat) / flat;
						x += dx * push;
						y += dy * push;
						moved = true;
					}
				}
			}
			if (!moved) break;
		}
		this.#px = x;
		this.#py = y;
	}
};

//#endregion
//#region ../../../home/user/fxpilot/sim/engine/src/core/lua/abi.ts
/** Library bits for fr_openlibs, in the order FiveM opens them. */
const LuaLib = {
	base: 1,
	table: 2,
	string: 4,
	math: 8,
	coroutine: 16,
	utf8: 32,
	debug: 64,
	msgpack: 128,
	json: 256,
	glm: 512
};
/** The libraries every FiveM Lua runtime opens. glm loads through require. */
const FIVEM_LIBS = LuaLib.base | LuaLib.table | LuaLib.string | LuaLib.math | LuaLib.coroutine | LuaLib.utf8 | LuaLib.debug | LuaLib.msgpack | LuaLib.json;
/** C functions fr_pushcfunction can push, after the upvalues they take. */
const CFunction = {
	require: 1,
	/** Citizen.InvokeNative. Upvalue: the invoker host function. */
	invokeNative: 2,
	/** Citizen.GetNative. Upvalue: the invoker host function. */
	getNative: 3,
	/** Citizen.InvokeNative2. Upvalue: the invoker host function. */
	invokeNative2: 4,
	pointerValueInt: 5,
	pointerValueFloat: 6,
	pointerValueVector: 7,
	returnResultAnyway: 8,
	resultAsInteger: 9,
	resultAsLong: 10,
	resultAsFloat: 11,
	resultAsString: 12,
	resultAsVector: 13,
	/** The marker that Citizen.ResultAsObject2 returns. */
	resultAsObject: 14,
	pointerValueIntInitialized: 15,
	pointerValueFloatInitialized: 16,
	awaitSentinel: 17,
	noop: 18,
	/** FiveM's print. Upvalue: a function that writes text to the console. */
	print: 19,
	/** Citizen.Trace. Upvalue: a function that writes text to the console. */
	trace: 20,
	/**
	* checked(checks, fn) returns fn behind a C function that checks its
	* arguments as FiveM's C functions do, one character of `checks` for each:
	* 's' a string, 'n' a number, 'i' an integer, '.' any value. They run
	* from the first argument to the last, or after a leading '<' from the
	* last to the first.
	*/
	checked: 21
};
/** Vector kinds used by fr_pushvector and fr_tovector. */
const VECTOR_KIND = {
	vector2: 2,
	vector3: 3,
	vector4: 4,
	quat: 5
};

//#endregion
//#region ../../../home/user/fxpilot/sim/engine/src/core/lua/errors.ts
/**
* An error raised by Lua code. The state that raised it keeps working.
*
* Host functions throw it to raise a Lua error with exactly this message;
* other exceptions they throw reach Lua as String(exception).
*/
var LuaError = class extends Error {
	name = "LuaError";
	kind;
	/** Lua's stack traceback at the point of the error, when one was recorded. */
	luaTraceback;
	constructor(message, kind = "runtime", luaTraceback) {
		super(message);
		this.kind = kind;
		this.luaTraceback = luaTraceback;
	}
	static kindOf(status) {
		switch (status) {
			case 3: return "syntax";
			case 4: return "memory";
			case 5: return "handler";
			default: return "runtime";
		}
	}
};
/**
* Thrown by a host function for a bad argument, which Lua reports as
* luaL_argerror does: "bad argument #n to 'name' (message)", with the
* position of the caller, naming the function as the script called it.
*/
var LuaArgumentError = class extends Error {
	name = "LuaArgumentError";
	/** The index of the argument, from 1. */
	argument;
	constructor(argument, message) {
		super(message);
		this.argument = argument;
	}
};
/**
* Thrown by a host function to raise a Lua error as luaL_error does: with
* the position of the Lua code that called it before the message.
*/
var LuaCallerError = class extends Error {
	name = "LuaCallerError";
};
/**
* A Lua state, or the whole runtime hosting it, can no longer run code: Lua
* panicked, the watchdog stopped a runaway script, or the WebAssembly module
* trapped. Every later call fails with the same error.
*/
var LuaFatalError = class extends Error {
	name = "LuaFatalError";
	/** Whether one state died or the runtime with all of its states. */
	scope;
	constructor(message, scope, options) {
		super(message, options);
		this.scope = scope;
	}
};
/** Whether `error` reports an exhausted native stack (V8 and SpiderMonkey wording). */
function isStackOverflow(error) {
	return error instanceof Error && (error instanceof RangeError || error.name === "InternalError") && /call stack|too much recursion/i.test(error.message);
}

//#endregion
//#region ../../../home/user/fxpilot/sim/engine/src/core/lua/values.ts
/**
* A CfxLua vector or quaternion. Components are single-precision floats, as in
* Lua; unused components are 0. Quaternions keep x, y, z and w by name.
*/
var LuaVector = class {
	type;
	x;
	y;
	z;
	w;
	constructor(type, x, y, z = 0, w = 0) {
		this.type = type;
		this.x = Math.fround(x);
		this.y = Math.fround(y);
		this.z = Math.fround(z);
		this.w = Math.fround(w);
	}
};
/** A number that reaches Lua as a float even when it is integral, as native float results do. */
var LuaFloat = class {
	value;
	constructor(value) {
		this.value = value;
	}
};

//#endregion
//#region ../../../home/user/fxpilot/sim/engine/src/core/lua/state.ts
/**
* Calls from JavaScript into Lua and back nest on one native stack, which
* overflows long before Lua's own C stack limit when several states call each
* other. Past this depth a call fails with an ordinary error instead.
*/
const MAX_NESTED_CALLS = 64;
/** The largest allocation limit; size_t is 32 bits in the module. */
const MAX_MEMORY_LIMIT = 4294967295;
let nestedCalls = 0;
const VECTOR_TYPES = {
	[VECTOR_KIND.vector2]: "vector2",
	[VECTOR_KIND.vector3]: "vector3",
	[VECTOR_KIND.vector4]: "vector4",
	[VECTOR_KIND.quat]: "quat"
};
const REF_TYPES = {
	[6]: "table",
	[7]: "function",
	[8]: "userdata",
	[2]: "userdata",
	[9]: "thread",
	[10]: "matrix"
};
/** The message Lua receives for an exception thrown by a host function. */
function errorMessage(error) {
	if (error instanceof LuaError || error instanceof LuaArgumentError || error instanceof LuaCallerError) return error.message;
	try {
		return String(error);
	} catch {
		return "host function threw a value that cannot be converted to a string";
	}
}
/** A Lua value held in the registry of its state until released. */
var LuaRef = class {
	state;
	type;
	#ref;
	constructor(state, ref, type) {
		this.state = state;
		this.type = type;
		this.#ref = ref;
	}
	/** The registry reference, or -1 once released. */
	get ref() {
		return this.#ref;
	}
	call(...args) {
		return this.state.call(this, ...args);
	}
	release() {
		if (this.#ref < 0) return;
		const ref = this.#ref;
		this.#ref = -1;
		this.state.unref(this, ref);
	}
};
/** A JavaScript function exposed to one Lua state. */
var LuaHostFunction = class {
	state;
	id;
	constructor(state, id) {
		this.state = state;
		this.id = id;
	}
};
/** The arguments of a host function call, read from the Lua stack. Indices start at 1. */
var HostArgs = class {
	state;
	L;
	count;
	constructor(state, L, count) {
		this.state = state;
		this.L = L;
		this.count = count;
	}
	/** The Lua type code of an argument (LUA_TNONE past the end). */
	type(index) {
		return this.state.runtime.exports.fr_type(this.L, index);
	}
	/**
	* The type of an argument as Lua's argument errors name it: the __name of
	* its metatable if that is a string, as luaL_typeerror finds it, or else
	* "no value", "light userdata" and so on.
	*/
	typeName(index) {
		const ex = this.state.runtime.exports;
		ex.fr_pushtypename(this.L, index);
		const name = this.state.read(this.L, -1);
		ex.fr_settop(this.L, -2);
		return name;
	}
	/**
	* The id that an argument holds if it is a userdata of the metatable
	* registered as `type`, as luaL_testudata finds it, or else 0; see
	* LuaState.newUserdata.
	*/
	userdata(index, type) {
		const { runtime } = this.state;
		return runtime.withString(`${type}\0`, (name) => runtime.exports.fr_testudata(this.L, index, name));
	}
	/** Whether an argument is a number of the integer subtype, as lua_isinteger tells. */
	isInteger(index) {
		return this.state.runtime.exports.fr_isinteger(this.L, index) !== 0;
	}
	/**
	* The index of upvalue `index` of the function that runs, from 1, which
	* reads as the arguments do: what LuaState.hostClosure closed over.
	*/
	upvalueIndex(index) {
		return this.state.runtime.exports.fr_upvalueindex(index + 1);
	}
	/** Upvalue `index` of the function that runs, from 1. */
	upvalue(index) {
		return this.state.read(this.L, this.upvalueIndex(index));
	}
	/** Replaces upvalue `index` of the function that runs, for its later calls to read. */
	setUpvalue(index, value) {
		this.state.push(this.L, value);
		this.state.runtime.exports.fr_replace(this.L, this.upvalueIndex(index));
	}
	get(index) {
		return this.state.read(this.L, index);
	}
	all() {
		const values = [];
		for (let i = 1; i <= this.count; i++) values.push(this.state.read(this.L, i));
		return values;
	}
	/**
	* An argument as lua_tointeger reads it: an integer, or a float or a
	* string that converts to one exactly; any other value reads as 0.
	*/
	integer(index) {
		return this.state.runtime.exports.fr_tointeger64(this.L, index);
	}
	/** The raw bytes of a string argument, or null for other types. */
	bytes(index) {
		if (this.type(index) !== 5) return null;
		return this.state.readBytes(this.L, index);
	}
	/** Whether an argument converts to an integer, as lua_tointegerx tells. */
	isIntegral(index) {
		return this.state.runtime.exports.fr_isintegral(this.L, index) !== 0;
	}
	/** Whether an argument is a number or a string that converts to one, as lua_isnumber tells. */
	isNumber(index) {
		return this.state.runtime.exports.fr_isnumber(this.L, index) !== 0;
	}
	/**
	* The bytes of an argument as lua_tolstring reads them: those of a
	* string, or of a number as Lua writes it, which it turns into that
	* string in place, as luaL_checkstring does, or null for other types.
	*/
	stringBytes(index) {
		const type = this.type(index);
		if (type !== 5 && type !== 3) return null;
		return this.state.readBytes(this.L, index);
	}
	/** An argument as lua_toboolean reads it: false for nil and false, true for any other value. */
	boolean(index) {
		return this.state.runtime.exports.fr_toboolean(this.L, index) !== 0;
	}
	/**
	* Reads the field `key` of an argument with `read`, as C code reads it
	* after lua_getfield, through the metamethods of the argument, whose
	* errors reach the script that called the function: `read` gets the
	* index of the field, as the arguments give it, while it is there.
	*/
	withField(index, key, read) {
		const ex = this.state.runtime.exports;
		this.state.push(this.L, key);
		ex.fr_gettable(this.L, index);
		try {
			return read(ex.fr_gettop(this.L));
		} finally {
			ex.fr_settop(this.L, -2);
		}
	}
};
/**
* One Lua state (one FiveM script runtime) inside a LuaRuntime.
*
* Every call into Lua is protected: a Lua error becomes a LuaError and the
* state keeps working. When Lua runs a host function that calls back into its
* own state, the nested call runs on the calling thread, as it would from C.
*/
var LuaState = class {
	runtime;
	id;
	/** The main thread. */
	L;
	#functions = [];
	#threads = [];
	#finalizer = new FinalizationRegistry((ref) => this.#release(ref));
	/** References to release once a host function returns them; see returning. */
	#returned = /* @__PURE__ */ new WeakSet();
	#onWarning;
	#warningDecoder = new TextDecoder();
	#warning = "";
	#entries = 0;
	#sliceStart = 0;
	/** When the watchdog last raised its error in this slice, if it did. */
	#interruptedAt;
	#watchdog;
	/** What hears of the lines of chunks, and the names of chunks by where the module has them. */
	#onLine;
	#chunkNames = /* @__PURE__ */ new Map();
	#closed = false;
	#dead;
	constructor(runtime, id, L, onWarning) {
		this.runtime = runtime;
		this.id = id;
		this.L = L;
		this.#onWarning = onWarning;
	}
	/** The error that stopped this state, if any. */
	get dead() {
		return this.runtime.crashed ?? this.#dead;
	}
	get closed() {
		return this.#closed;
	}
	/** Bytes allocated by this state. */
	get memoryUsed() {
		this.#checkOpen();
		return this.runtime.exports.fr_memused(this.L) >>> 0;
	}
	/** Allocation limit in bytes; 0 means unlimited. Allocations past it raise memory errors. */
	get memoryLimit() {
		this.#checkOpen();
		return this.runtime.exports.fr_getmemlimit(this.L) >>> 0;
	}
	set memoryLimit(bytes) {
		this.#checkOpen();
		if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_MEMORY_LIMIT) throw new RangeError(`Invalid memory limit: ${bytes}`);
		this.runtime.exports.fr_setmemlimit(this.L, bytes);
	}
	openLibs(mask) {
		this.#enter((L) => {
			const ex = this.runtime.exports;
			const top = ex.fr_gettop(L);
			const status = ex.fr_openlibs(L, mask);
			if (status !== 0) throw this.#popError(L, status, top, false);
		});
	}
	/** Compiles a chunk. `chunkname` follows Lua: "@file.lua", "=name" or the source itself. */
	load(source, chunkname, mode = "bt") {
		const chunk = typeof source === "string" ? new TextEncoder().encode(source) : source;
		return this.#enter((L) => {
			const ex = this.runtime.exports;
			const top = ex.fr_gettop(L);
			const status = this.runtime.withChunk(chunk, chunkname, mode, (buf, length, name, modePtr) => ex.fr_load(L, buf, length, name, modePtr));
			if (status !== 0) throw this.#popError(L, status, top, false);
			if (this.#onLine !== void 0) ex.fr_chunklines(L);
			return this.#popRef(L);
		});
	}
	/** Compiles and runs a chunk, returning its results. */
	run(source, chunkname, ...args) {
		const fn = this.load(source, chunkname);
		try {
			return this.call(fn, ...args);
		} finally {
			fn.release();
		}
	}
	/** Calls a Lua value in protected mode and returns all of its results. */
	call(fn, ...args) {
		return this.callWith({}, fn, ...args);
	}
	/** Calls a Lua value as call does, but on the main thread (see CallOptions). */
	callOnMain(fn, ...args) {
		return this.callWith({ onMain: true }, fn, ...args);
	}
	/** Calls a Lua value as call does, in the ways `options` says. */
	callWith(options, fn, ...args) {
		return this.#enter((L) => {
			const ex = this.runtime.exports;
			const base = ex.fr_gettop(L);
			this.push(L, fn);
			for (const arg of args) this.push(L, arg);
			const status = ex.fr_pcall(L, args.length, -1);
			if (status !== 0) throw this.#popError(L, status, base, true);
			const top = ex.fr_gettop(L);
			const results = [];
			for (let i = base + 1; i <= top; i++) {
				const bytes = options.bytes === true && ex.fr_type(L, i) === 5;
				results.push(bytes ? this.readBytes(L, i) : this.read(L, i));
			}
			ex.fr_settop(L, base);
			return results;
		}, options.onMain === true ? this.L : void 0);
	}
	/**
	* A new table with `fields`, as lua_createtable makes one with room for
	* them, which then gets them in their order.
	*/
	createTable(fields) {
		return this.#enter((L) => {
			const ex = this.runtime.exports;
			ex.fr_createtable(L, 0, fields.length);
			for (const [key, value] of fields) {
				this.push(L, key);
				this.push(L, value);
				ex.fr_rawset(L, -3);
			}
			return this.#popRef(L);
		});
	}
	/**
	* Loads `library` by `name`, as luaL_requiref loads the libraries of C
	* with a global: as a loaded module, which require returns and errors
	* name its functions by, and as the global of its name.
	*/
	setLibrary(name, library) {
		this.#enter((L) => {
			this.push(L, name);
			this.push(L, library);
			this.runtime.exports.fr_setlib(L);
		});
	}
	/** Reads a global without invoking metamethods. */
	getGlobal(name) {
		return this.#enter((L) => {
			const ex = this.runtime.exports;
			ex.fr_pushglobaltable(L);
			this.push(L, name);
			ex.fr_rawget(L, -2);
			const value = this.read(L, -1);
			ex.fr_settop(L, -3);
			return value;
		});
	}
	/** Sets a global without invoking metamethods. */
	setGlobal(name, value) {
		this.#enter((L) => {
			const ex = this.runtime.exports;
			ex.fr_pushglobaltable(L);
			this.push(L, name);
			this.push(L, value);
			ex.fr_rawset(L, -3);
			ex.fr_settop(L, -2);
		});
	}
	/** FiveM's require: returns loaded libraries and opens 'glm' on demand. */
	requireFunction() {
		return this.cFunction(CFunction.require);
	}
	/** C function `which` of the module (see CFunction), closing over `upvalues`. */
	cFunction(which, ...upvalues) {
		return this.#enter((L) => {
			for (const value of upvalues) this.push(L, value);
			this.runtime.exports.fr_pushcfunction(L, which, upvalues.length);
			return this.#popRef(L);
		});
	}
	/** Exposes a JavaScript function to this state. Host functions live as long as the state. */
	hostFunction(fn) {
		this.#checkOpen();
		this.#functions.push(fn);
		return new LuaHostFunction(this, this.#functions.length - 1);
	}
	/**
	* A Lua function that calls host function `fn` and closes over
	* `upvalues`, which its calls read with HostArgs.upvalue. Each is a
	* closure of its own, as collectable as any value, while `fn` stays one.
	*/
	hostClosure(fn, ...upvalues) {
		if (fn.state !== this) throw new TypeError("Host function belongs to another Lua state");
		return this.#enter((L) => {
			for (const value of upvalues) this.push(L, value);
			this.runtime.exports.fr_pushhostclosure(L, fn.id, upvalues.length);
			return this.#popRef(L);
		});
	}
	/**
	* The metatable registered as `name`, created with its __name if there is
	* none, as luaL_newmetatable does, which then gets `fields` in their order.
	*/
	newMetatable(name, fields) {
		return this.#enter((L) => {
			const ex = this.runtime.exports;
			this.runtime.withString(`${name}\0`, (ptr) => ex.fr_newmetatable(L, ptr));
			for (const [key, value] of fields) {
				this.push(L, key);
				this.push(L, value);
				ex.fr_rawset(L, -3);
			}
			return this.#popRef(L);
		});
	}
	/**
	* Marks `ref` to be released as soon as a host function returns it, so
	* that Lua alone holds the value then, as it holds what C functions return.
	*/
	returning(ref) {
		this.#returned.add(ref);
		return ref;
	}
	/**
	* `n` written as LUA_NUMBER_FMT writes floats, which C libraries write
	* them with, unlike tostring, which adds .0 to those that look integral.
	*/
	formatFloat(n) {
		return this.#enter((L) => {
			this.runtime.exports.fr_pushformatted(L, n);
			const text = this.read(L, -1);
			this.runtime.exports.fr_settop(L, -2);
			return text;
		});
	}
	/**
	* The number that `text` is, as lua_stringtonumber converts it, with
	* floats as LuaFloat, so that they stay floats, or undefined if it is none.
	*/
	stringToNumber(text) {
		return this.#enter((L) => {
			const ex = this.runtime.exports;
			if (this.runtime.withString(`${text}\0`, (ptr) => ex.fr_stringtonumber(L, ptr)) === 0) return void 0;
			const value = ex.fr_isinteger(L, -1) === 0 ? new LuaFloat(ex.fr_tonumber(L, -1)) : this.read(L, -1);
			ex.fr_settop(L, -2);
			return value;
		});
	}
	/** Sets a field of a table without invoking metamethods. */
	rawSet(table, key, value) {
		this.#enter((L) => {
			const ex = this.runtime.exports;
			this.push(L, table);
			this.push(L, key);
			this.push(L, value);
			ex.fr_rawset(L, -3);
			ex.fr_settop(L, -2);
		});
	}
	/**
	* A new userdata that holds `id`, with the metatable registered as `type`,
	* as C libraries make their objects; HostArgs.userdata finds the id.
	*/
	newUserdata(type, id) {
		return this.#enter((L) => {
			this.runtime.withString(`${type}\0`, (ptr) => this.runtime.exports.fr_newudata(L, ptr, id));
			return this.#popRef(L);
		});
	}
	/**
	* Interrupts scripts that run too long without returning to JavaScript.
	* Applies to threads created after the call, so set it before running code.
	*/
	setWatchdog(options) {
		this.#checkOpen();
		if (options === null) {
			this.#watchdog = void 0;
			this.runtime.exports.fr_sethook(this.L, 0);
			return;
		}
		const { timeoutMs, killAfterMs = timeoutMs * 2, interval = 1e3 } = options;
		if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new RangeError(`Invalid watchdog timeout: ${timeoutMs}`);
		if (!(killAfterMs >= timeoutMs)) throw new RangeError(`The watchdog must stop a state after its timeout, not ${killAfterMs}`);
		if (!Number.isInteger(interval) || interval < 1 || interval > 2147483647) throw new RangeError(`Invalid watchdog interval: ${interval}`);
		this.#watchdog = {
			timeoutMs,
			killAfterMs,
			interval
		};
		this.runtime.exports.fr_sethook(this.L, interval);
	}
	/**
	* Tells `listener` of the lines of chunks: those that can run, as negative
	* numbers, as chunks load, and those that run, as they do, which takes time.
	* Applies to threads created after the call, so set it before running code.
	*/
	watchLines(listener) {
		this.#checkOpen();
		this.#onLine = listener;
		this.runtime.exports.fr_watchlines(this.L, this.#watchdog?.interval ?? 0);
	}
	/** Takes a line of the chunk named at `source`, for the fiverunner.line import. */
	line(source, length, line) {
		let chunk = line < 0 ? void 0 : this.#chunkNames.get(source);
		if (chunk === void 0) {
			chunk = this.runtime.readString(source, length);
			this.#chunkNames.set(source, chunk);
		}
		this.#onLine?.(chunk, line);
	}
	/** Runs a full garbage collection cycle. */
	collectGarbage() {
		this.#enter((L) => {
			this.runtime.exports.fr_gc(L, 2, 0);
		});
	}
	/** Closes the state, running pending finalizers. A state that died is only discarded. */
	close() {
		if (this.#closed) return;
		if (this.#entries > 0 || this.#threads.length > 0) throw new Error("Cannot close a Lua state while it is running");
		if (this.dead) {
			this.#closed = true;
			this.runtime.forget(this.id);
			return;
		}
		this.runtime.checkEnter();
		this.#closed = true;
		this.#startSlice();
		try {
			this.runtime.exports.fr_close(this.L);
		} catch (error) {
			throw this.runtime.escaped(error);
		} finally {
			this.runtime.forget(this.id);
		}
	}
	/** Pushes a JavaScript value onto the stack of thread L. */
	push(L, value) {
		const ex = this.runtime.exports;
		switch (typeof value) {
			case "undefined":
				ex.fr_pushnil(L);
				return;
			case "boolean":
				ex.fr_pushboolean(L, value ? 1 : 0);
				return;
			case "number":
				if (Number.isSafeInteger(value) && !Object.is(value, -0)) ex.fr_pushinteger(L, value);
				else ex.fr_pushnumber(L, value);
				return;
			case "bigint":
				ex.fr_pushinteger64(L, BigInt.asIntN(64, value));
				return;
			case "string":
				this.runtime.withString(value, (ptr, length) => ex.fr_pushlstring(L, ptr, length));
				return;
			case "object":
				if (value === null) ex.fr_pushnil(L);
				else if (value instanceof Uint8Array) this.runtime.withBytes(value, (ptr, length) => ex.fr_pushlstring(L, ptr, length));
				else if (value instanceof LuaFloat) ex.fr_pushnumber(L, value.value);
				else if (value instanceof LuaVector) ex.fr_pushvector(L, VECTOR_KIND[value.type], value.x, value.y, value.z, value.w);
				else if (value instanceof LuaRef) {
					if (value.state !== this) throw new TypeError("LuaRef belongs to another Lua state");
					if (value.ref < 0) throw new TypeError("LuaRef has been released");
					ex.fr_getref(L, value.ref);
				} else if (value instanceof LuaHostFunction) {
					if (value.state !== this) throw new TypeError("Host function belongs to another Lua state");
					ex.fr_pushhostfunction(L, value.id);
				} else throw new TypeError(`Cannot pass ${Object.prototype.toString.call(value)} to Lua`);
				return;
			default: throw new TypeError(`Cannot pass a ${typeof value} to Lua`);
		}
	}
	/** Reads the value at `index` on thread L. */
	read(L, index) {
		const ex = this.runtime.exports;
		const type = ex.fr_type(L, index);
		switch (type) {
			case -1:
			case 0: return null;
			case 1: return ex.fr_toboolean(L, index) !== 0;
			case 3: {
				const n = ex.fr_tonumber(L, index);
				if (ex.fr_isinteger(L, index) === 0 || Number.isSafeInteger(n)) return n;
				return ex.fr_tointeger64(L, index);
			}
			case 5: {
				const ptr = ex.fr_tolstring(L, index, this.runtime.out) >>> 0;
				return this.runtime.readString(ptr, this.runtime.view.getUint32(this.runtime.out, true));
			}
			case 4: {
				const out = this.runtime.out;
				const kind = ex.fr_tovector(L, index, out);
				const view = this.runtime.view;
				const size = kind === VECTOR_KIND.quat ? 4 : kind;
				const component = (i) => i < size ? view.getFloat32(out + i * 4, true) : 0;
				return new LuaVector(VECTOR_TYPES[kind] ?? "vector4", component(0), component(1), component(2), component(3));
			}
			default:
				ex.fr_pushvalue(L, index);
				return this.#popRef(L, REF_TYPES[type] ?? "userdata");
		}
	}
	/** Reads a string at `index` as bytes. */
	readBytes(L, index) {
		const ptr = this.runtime.exports.fr_tolstring(L, index, this.runtime.out) >>> 0;
		return this.runtime.readBytes(ptr, this.runtime.view.getUint32(this.runtime.out, true));
	}
	/** Called by LuaRef.release. */
	unref(ref, value) {
		this.#finalizer.unregister(ref);
		this.#release(value);
	}
	/**
	* Runs host function `fn` for the fiverunner.call import. Only Lua errors and
	* fatal errors may leave it: any other exception would unwind Lua frames
	* without Lua noticing.
	*/
	dispatch(L, fn, nargs) {
		if (this.#dead) throw this.#dead;
		const host = this.#functions[fn];
		if (host === void 0) throw this.runtime.crash(/* @__PURE__ */ new Error(`Unknown host function ${fn}`));
		this.#threads.push(L);
		try {
			const result = host(new HostArgs(this, L, nargs));
			this.#throwIfDead();
			if (result === void 0) return 0;
			const values = Array.isArray(result) ? result : [result];
			for (const value of values) this.push(L, value);
			for (const value of values) if (value instanceof LuaRef && this.#returned.delete(value)) value.release();
			return values.length;
		} catch (error) {
			if (error instanceof WebAssembly.Exception) throw error;
			this.#throwIfDead();
			if (error instanceof WebAssembly.RuntimeError || isStackOverflow(error)) throw this.runtime.crash(error);
			this.#pushInLua(L, errorMessage(error));
			if (error instanceof LuaArgumentError) {
				this.#pushInLua(L, error.argument);
				return -2;
			}
			return error instanceof LuaCallerError ? -3 : -1;
		} finally {
			this.#threads.pop();
		}
	}
	/**
	* Runs the watchdog for the fiverunner.hook import. It raises its error
	* once in each timeout, so that the code that handles the error, such as
	* what reports the errors of threads, has a timeout of its own to run.
	*/
	hook(L) {
		if (this.#dead) throw this.#dead;
		const watchdog = this.#watchdog;
		if (watchdog === void 0) return 0;
		const now = performance.now();
		const elapsed = now - this.#sliceStart;
		if (elapsed >= watchdog.killAfterMs) throw this.#die(`Lua state stopped: a script kept running for ${Math.round(elapsed)} ms after the watchdog raised an error`);
		if (now - (this.#interruptedAt ?? this.#sliceStart) < watchdog.timeoutMs) return 0;
		this.#interruptedAt = now;
		this.#pushInLua(L, `script ran for more than ${watchdog.timeoutMs} ms without yielding (missing Wait in a loop?)`);
		return 1;
	}
	/** Starts a slice of time that scripts run in until they return to JavaScript. */
	#startSlice() {
		this.#sliceStart = performance.now();
		this.#interruptedAt = void 0;
	}
	/** Handles the fiverunner.panic import; returns the error to throw. */
	panic(L) {
		const ex = this.runtime.exports;
		let message = "error object is not a string";
		if (ex.fr_type(L, -1) === 5) {
			const ptr = ex.fr_tolstring(L, -1, this.runtime.out) >>> 0;
			message = this.runtime.readString(ptr, this.runtime.view.getUint32(this.runtime.out, true));
		}
		return this.#die(`PANIC: unprotected error in call to Lua API (${message})`);
	}
	/** Handles the fiverunner.warn import: joins the pieces of a warning and reports it. */
	warn(piece, more) {
		this.#warning += this.#warningDecoder.decode(piece, { stream: more });
		if (more) return;
		const message = this.#warning;
		this.#warning = "";
		const onWarning = this.#onWarning;
		if (onWarning === void 0) this.runtime.write("stderr", `Lua warning: ${message}\n`);
		else this.runtime.notify(() => onWarning(message));
	}
	#die(message) {
		this.#dead ??= new LuaFatalError(message, "state");
		return this.#dead;
	}
	#throwIfDead() {
		const dead = this.dead;
		if (dead) throw dead;
	}
	#checkOpen() {
		this.#throwIfDead();
		if (this.#closed) throw new Error("Lua state is closed");
	}
	/** Pushes inside a host call or hook, where only Lua errors may unwind; anything else crashes. */
	#pushInLua(L, value) {
		try {
			this.push(L, value);
		} catch (error) {
			if (error instanceof WebAssembly.Exception) throw error;
			throw this.runtime.crash(error);
		}
	}
	/**
	* Runs `body` against `thread`, by default the current thread: the one that
	* made the innermost active host call, or the main thread. Restores the
	* stack if JavaScript throws midway, and translates exceptions that escaped
	* the module.
	*/
	#enter(body, thread) {
		this.#checkOpen();
		this.runtime.checkEnter();
		if (nestedCalls >= 64) throw new RangeError(`Too many nested calls between JavaScript and Lua (${64})`);
		const L = thread ?? this.#threads.at(-1) ?? this.L;
		const ex = this.runtime.exports;
		const top = ex.fr_gettop(L);
		if (this.#entries === 0) this.#startSlice();
		this.#entries++;
		nestedCalls++;
		try {
			return body(L);
		} catch (error) {
			const escaped = this.runtime.escaped(error);
			if (escaped === error && !(error instanceof WebAssembly.Exception) && !(error instanceof LuaFatalError)) ex.fr_settop(L, top);
			throw escaped;
		} finally {
			nestedCalls--;
			this.#entries--;
		}
	}
	/** Pops the value on top into the registry. */
	#popRef(L, type) {
		const ex = this.runtime.exports;
		const refType = type ?? REF_TYPES[ex.fr_type(L, -1)] ?? "userdata";
		const ref = new LuaRef(this, ex.fr_ref(L), refType);
		this.#finalizer.register(ref, ref.ref, ref);
		return ref;
	}
	/** Pops the error object of a failed call above `base` into a LuaError. */
	#popError(L, status, base, traceback) {
		const ex = this.runtime.exports;
		const runtime = this.runtime;
		if (ex.fr_type(L, -1) !== 5 && ex.fr_type(L, -1) !== 3) ex.fr_tostring(L, -1);
		const messagePtr = ex.fr_tolstring(L, -1, runtime.out) >>> 0;
		const message = runtime.readString(messagePtr, runtime.view.getUint32(runtime.out, true));
		let luaTraceback;
		if (traceback) {
			const ptr = ex.fr_traceback(L, runtime.out) >>> 0;
			if (ptr !== 0) luaTraceback = runtime.readString(ptr, runtime.view.getUint32(runtime.out, true));
		}
		ex.fr_settop(L, base);
		return new LuaError(message, LuaError.kindOf(status), luaTraceback);
	}
	#release(ref) {
		if (this.#closed || this.dead) return;
		this.runtime.exports.fr_unref(this.#threads.at(-1) ?? this.L, ref);
	}
};

//#endregion
//#region ../../../home/user/fxpilot/sim/engine/src/core/lua/runtime.ts
const WASI_EBADF = 8;
const WASI_ESPIPE = 70;
/** Scratch space for strings passed into the module; larger ones get their own block. */
const SCRATCH_MIN = 4096;
const SCRATCH_MAX = 1048576;
/** Converts milliseconds to WASI nanoseconds without losing precision to doubles. */
function nanoseconds(ms) {
	const whole = Math.trunc(ms);
	return BigInt(whole) * 1000000n + BigInt(Math.round((ms - whole) * 1e6));
}
function describe(error) {
	return error instanceof Error ? error.message : String(error);
}
/** Rethrows outside the current call stack, so the error is reported but cannot unwind it. */
function reportLater(error) {
	queueMicrotask(() => {
		throw error;
	});
}
/** Prints to the console one line at a time, holding back a line until it ends. */
function consoleOutput() {
	const pending = {
		stdout: "",
		stderr: ""
	};
	return (stream, text) => {
		const lines = (pending[stream] + text).split("\n");
		pending[stream] = lines.pop() ?? "";
		for (const line of lines) if (stream === "stdout") console.log(line);
		else console.error(line);
	};
}
/**
* One instance of cfxlua.wasm. Like a FiveM process, it hosts any number of
* Lua states that share a heap, and process-wide counters such as the one
* behind tostring() of tables.
*
* A trap, a stack overflow inside the module or an exception escaping it
* leaves the shared heap in an unknown state, so the runtime crashes: every
* state in it fails from then on with the same LuaFatalError.
*/
var LuaRuntime = class LuaRuntime {
	#exports;
	#memory;
	#heap = /* @__PURE__ */ new Uint8Array(0);
	#view = /* @__PURE__ */ new DataView(/* @__PURE__ */ new ArrayBuffer(0));
	#encoder = new TextEncoder();
	#decoder = new TextDecoder();
	#streams = [new TextDecoder(), new TextDecoder()];
	#output;
	#now;
	#states = /* @__PURE__ */ new Map();
	#nextStateId = 1;
	#scratch = 0;
	#scratchSize = 0;
	#scratchBusy = false;
	#out = 0;
	#stackBase = 0;
	#importDepth = 0;
	#handlerDepth = 0;
	#crashed;
	constructor(options) {
		this.#output = options.output ?? consoleOutput();
		this.#now = options.now ?? Date.now;
	}
	static async create(module, options = {}) {
		const runtime = new LuaRuntime(options);
		const instance = await WebAssembly.instantiate(module, runtime.#imports());
		runtime.#init(instance);
		return runtime;
	}
	get exports() {
		return this.#exports;
	}
	/** The error that crashed this runtime, if it has crashed. */
	get crashed() {
		return this.#crashed;
	}
	get heap() {
		if (this.#heap.buffer !== this.#memory.buffer) this.#refreshViews();
		return this.#heap;
	}
	get view() {
		if (this.#view.buffer !== this.#memory.buffer) this.#refreshViews();
		return this.#view;
	}
	/** A 16-byte block for out-parameters. */
	get out() {
		return this.#out;
	}
	newState(options = {}) {
		this.checkEnter();
		const id = this.#nextStateId++;
		const L = this.#exports.fr_newstate(id);
		if (L === 0) throw new RangeError("Not enough memory to create a Lua state");
		const state = new LuaState(this, id, L, options.onWarning);
		this.#states.set(id, state);
		try {
			if (options.memoryLimit !== void 0) state.memoryLimit = options.memoryLimit;
			if (options.watchdog !== void 0) state.setWatchdog(options.watchdog);
			state.openLibs(options.libs ?? FIVEM_LIBS);
		} catch (error) {
			state.close();
			throw error;
		}
		return state;
	}
	/** Throws when JavaScript may not call into the module: it crashed, or a handler is running. */
	checkEnter() {
		if (this.#crashed) throw this.#crashed;
		if (this.#handlerDepth > 0) throw new Error("Cannot call into Lua from an output or warning handler");
	}
	/** Called by LuaState.close. */
	forget(id) {
		this.#states.delete(id);
	}
	/** Marks the runtime as crashed and returns the error that reports it. */
	crash(cause) {
		this.#crashed ??= new LuaFatalError(`Lua runtime crashed: ${describe(cause)}`, "runtime", { cause });
		return this.#crashed;
	}
	/**
	* Translates an exception thrown while JavaScript was calling into the
	* module. Lua errors unwinding to an enclosing Lua frame pass through;
	* anything that unwound frames nothing can recover crashes the runtime.
	* Errors thrown by JavaScript between calls are returned unchanged.
	*/
	escaped(error) {
		if (this.#crashed) return this.#crashed;
		if (error instanceof WebAssembly.Exception) return this.#importDepth > 0 ? error : this.crash(error);
		if (error instanceof LuaFatalError) {
			if (this.#importDepth === 0) this.#exports.fr_stackrestore(this.#stackBase);
			return error;
		}
		if (error instanceof WebAssembly.RuntimeError || isStackOverflow(error)) return this.crash(error);
		return error;
	}
	/** Writes to the output like the module's stdout and stderr. Never throws. */
	write(stream, text) {
		this.notify(() => this.#output(stream, text));
	}
	/**
	* Runs an output or warning handler while Lua may be running below it. The
	* handler cannot call into Lua, and what it throws is reported
	* asynchronously instead of unwinding through the module.
	*/
	notify(handler) {
		this.#handlerDepth++;
		try {
			handler();
		} catch (error) {
			reportLater(error);
		} finally {
			this.#handlerDepth--;
		}
	}
	readString(ptr, length) {
		return this.#decoder.decode(this.heap.subarray(ptr, ptr + length));
	}
	readBytes(ptr, length) {
		return this.heap.slice(ptr, ptr + length);
	}
	/** Copies `text` into module memory as UTF-8 for the duration of `use`. */
	withString(text, use) {
		const capacity = text.length * 3;
		if (!this.#scratchBusy && this.#ensureScratch(capacity)) {
			const { written } = this.#encoder.encodeInto(text, this.heap.subarray(this.#scratch, this.#scratch + capacity));
			return this.#useScratch(written, use);
		}
		return this.withBytes(this.#encoder.encode(text), use);
	}
	/** Copies `bytes` into module memory for the duration of `use`. */
	withBytes(bytes, use) {
		if (!this.#scratchBusy && this.#ensureScratch(bytes.length)) {
			this.heap.set(bytes, this.#scratch);
			return this.#useScratch(bytes.length, use);
		}
		const ptr = this.alloc(bytes.length);
		try {
			this.heap.set(bytes, ptr);
			return use(ptr, bytes.length);
		} finally {
			this.#exports.free(ptr);
		}
	}
	/**
	* Copies a chunk with its name and mode into one block for fr_load. The
	* parser can run Lua code (finalizers) while it reads, so the chunk never
	* lives in the shared scratch space.
	*/
	withChunk(chunk, name, mode, use) {
		const nameBytes = this.#encoder.encode(`${name}\0`);
		const modeBytes = this.#encoder.encode(`${mode}\0`);
		const ptr = this.alloc(chunk.length + nameBytes.length + modeBytes.length);
		try {
			const heap = this.heap;
			heap.set(chunk, ptr);
			heap.set(nameBytes, ptr + chunk.length);
			heap.set(modeBytes, ptr + chunk.length + nameBytes.length);
			return use(ptr, chunk.length, ptr + chunk.length, ptr + chunk.length + nameBytes.length);
		} finally {
			this.#exports.free(ptr);
		}
	}
	alloc(size) {
		const ptr = this.#exports.malloc(Math.max(size, 1));
		if (ptr === 0) throw new RangeError("The Lua runtime is out of memory");
		return ptr >>> 0;
	}
	#ensureScratch(size) {
		if (size <= this.#scratchSize) return true;
		if (size > SCRATCH_MAX) return false;
		let next = Math.max(this.#scratchSize * 2, SCRATCH_MIN);
		while (next < size) next *= 2;
		const ptr = this.alloc(next);
		if (this.#scratch !== 0) this.#exports.free(this.#scratch);
		this.#scratch = ptr;
		this.#scratchSize = next;
		return true;
	}
	#useScratch(length, use) {
		this.#scratchBusy = true;
		try {
			return use(this.#scratch, length);
		} finally {
			this.#scratchBusy = false;
		}
	}
	#refreshViews() {
		this.#heap = new Uint8Array(this.#memory.buffer);
		this.#view = new DataView(this.#memory.buffer);
	}
	#init(instance) {
		this.#exports = instance.exports;
		this.#memory = this.#exports.memory;
		this.#refreshViews();
		this.#exports._initialize();
		this.#stackBase = this.#exports.fr_stacksave();
		this.#out = this.alloc(16);
		this.#ensureScratch(SCRATCH_MIN);
	}
	#state(vm) {
		const state = this.#states.get(vm);
		if (state === void 0) throw this.crash(/* @__PURE__ */ new Error(`Call from unknown Lua state ${vm}`));
		return state;
	}
	#imports() {
		return {
			fiverunner: {
				call: (vm, L, fn, nargs) => {
					if (this.#crashed) throw this.#crashed;
					const state = this.#state(vm);
					this.#importDepth++;
					try {
						return state.dispatch(L >>> 0, fn, nargs);
					} finally {
						this.#importDepth--;
					}
				},
				hook: (vm, L) => {
					if (this.#crashed) throw this.#crashed;
					const state = this.#state(vm);
					this.#importDepth++;
					try {
						return state.hook(L >>> 0);
					} finally {
						this.#importDepth--;
					}
				},
				line: (vm, source, length, line) => {
					this.#states.get(vm)?.line(source >>> 0, length >>> 0, line);
				},
				panic: (vm, L) => {
					throw this.#state(vm).panic(L >>> 0);
				},
				warn: (vm, msg, len, tocont) => {
					const ptr = msg >>> 0;
					this.#states.get(vm)?.warn(this.heap.subarray(ptr, ptr + (len >>> 0)), tocont !== 0);
				}
			},
			env: {
				emscripten_notify_memory_growth: () => this.#refreshViews(),
				__syscall_dup3: () => -52
			},
			wasi_snapshot_preview1: {
				fd_write: (fd, iovs, count, written) => {
					if (fd !== 1 && fd !== 2) return WASI_EBADF;
					const view = this.view;
					let total = 0;
					let text = "";
					for (let i = 0; i < count; i++) {
						const ptr = view.getUint32(iovs + i * 8, true);
						const length = view.getUint32(iovs + i * 8 + 4, true);
						text += this.#streams[fd - 1].decode(this.heap.subarray(ptr, ptr + length), { stream: true });
						total += length;
					}
					view.setUint32(written, total, true);
					if (text !== "") this.write(fd === 1 ? "stdout" : "stderr", text);
					return 0;
				},
				fd_read: (fd, _iovs, _count, read) => {
					if (fd !== 0) return WASI_EBADF;
					this.view.setUint32(read, 0, true);
					return 0;
				},
				fd_seek: (fd) => fd <= 2 ? WASI_ESPIPE : WASI_EBADF,
				fd_close: (fd) => fd <= 2 ? 0 : WASI_EBADF,
				clock_time_get: (clock, _precision, time) => {
					const ms = clock === 0 ? this.#now() : performance.now();
					this.view.setBigUint64(time, nanoseconds(ms), true);
					return 0;
				}
			}
		};
	}
};

//#endregion
//#region bench.ts
const [, , here, maps, wasmLua, X = "3907", Y = "29", Z = "28"] = process.argv;
const [cx, cy, cz] = [
	Number(X),
	Number(Y),
	Number(Z)
];
const native = createRequire(import.meta.url)(join(here, "colisao.node"));
const { instance } = await WebAssembly.instantiate(readFileSync(join(here, "colisao.wasm")), {});
const w = instance.exports;
const out = /* @__PURE__ */ new Float64Array(8);
const index = indexMap([{
	name: basename(maps),
	path: maps
}], maps);
const map = new GameMap();
map.fill(index);
const near = index.sources.filter((s) => s.min[0] < cx + 200 && s.max[0] > cx - 200 && s.min[1] < cy + 200 && s.max[1] > cy - 200);
let triangles = 0;
const lean = new Lean();
for (const s of near) {
	const cells = readCells(s), t = cells.triangles;
	if (t.length === 0) continue;
	triangles += t.length / 9;
	native.add(t);
	lean.add(cells, s.min, s.max);
	const p = w.alloc(t.length);
	new Float32Array(w.memory.buffer, p, t.length).set(t);
	w.add(p, t.length);
}
if (index.sources.length === 0) console.log(index.report);
console.log(`mapa: ${index.sources.length} peças, perto ${near.length}, ${triangles} triângulos`);
let seed = 7;
const rnd = () => (seed = seed * 1103515245 + 12345 & 2147483647) / 2147483647;
const spots = [];
for (let i = 0; i < 2e4 && spots.length < 1e3; i++) {
	const [x, y] = [cx + (rnd() - .5) * 120, cy + (rnd() - .5) * 120];
	const g = map.ground(x, y, cz + 15 * rnd());
	if (g !== void 0) spots.push([
		x,
		y,
		g
	]);
}
const rays = spots.map(([x, y, z]) => {
	const a = rnd() * 7;
	const r = 5 + rnd() * 45;
	return [
		x,
		y,
		z + 1.6,
		x + Math.cos(a) * r,
		y + Math.sin(a) * r,
		z + 1.6 - 3 * rnd()
	];
});
const walks = spots.map(([x, y, z]) => {
	const a = rnd() * 7;
	return [
		x,
		y,
		z,
		x + Math.cos(a) * .12,
		y + Math.sin(a) * .12
	];
});
console.log(`${spots.length} lugares`);
const best = (n, run) => {
	for (let i = 0; i < 5; i++) run();
	let ms = Infinity;
	for (let i = 0; i < 12; i++) {
		const t = performance.now();
		run();
		ms = Math.min(ms, performance.now() - t);
	}
	return ms * 1e3 / n;
};
const table = {};
const put = (name, us) => table[name] = Object.fromEntries(Object.entries(us).map(([k, v]) => [k, v.toFixed(2) + " us"]));
let sink = 0;
const mem = () => new Float64Array(w.memory.buffer, w.out(), 8);
let o = mem();
let bad = 0;
for (const [x, y, z] of spots) {
	const a = map.ground(x, y, z + 1);
	const b = native.ground(x, y, z + 1);
	const c = w.ground(x, y, z + 1);
	if (!(Math.abs((a ?? NaN) - b) < 1e-6) || b !== c) bad++;
}
for (const r of rays) {
	const a = map.ray(r.slice(0, 3), r.slice(3));
	const k = native.ray(...r, out);
	const k2 = w.ray(...r);
	o = mem();
	const len = Math.hypot(r[3] - r[0], r[4] - r[1], r[5] - r[2]);
	if (a === void 0 !== (k === 0) || k !== k2 || a && Math.abs(a.distance - out[0] * len) > 1e-6) bad++;
}
for (const r of walks) {
	const a = map.walk(r.slice(0, 3), r[3], r[4]);
	native.walk(...r, out);
	w.walk(...r);
	o = mem();
	if (Math.hypot(a.at[0] - out[0], a.at[1] - out[1], a.at[2] - out[2]) > 1e-6 || out[0] !== o[0]) bad++;
}
let badLean = 0;
for (const [x, y, z] of spots) if (native.ground(x, y, z + 1) !== lean.ground(x, y, z + 1)) badLean++;
for (const r of rays) if (native.ray(...r, out) !== lean.ray(...r) || lean.last[0] !== out[0] && native.ray(...r, out) !== 0) badLean++;
for (const r of walks) {
	native.walk(...r, out);
	const m = /* @__PURE__ */ new Float64Array(3);
	lean.walk(...r, m);
	if (Math.hypot(m[0] - out[0], m[1] - out[1], m[2] - out[2]) > 1e-9) badLean++;
}
console.log(`js enxuto diferente: ${badLean}`);
console.log(`respostas diferentes: ${bad} de ${spots.length * 3}`);
put("ground", {
	"js enxuto": best(spots.length, () => {
		for (const [x, y, z] of spots) sink += lean.ground(x, y, z + 1);
	}),
	js: best(spots.length, () => {
		for (const [x, y, z] of spots) sink += map.ground(x, y, z + 1) ?? 0;
	}),
	wasm: best(spots.length, () => {
		for (const [x, y, z] of spots) sink += w.ground(x, y, z + 1);
	}),
	nativo: best(spots.length, () => {
		for (const [x, y, z] of spots) sink += native.ground(x, y, z + 1);
	})
});
const rr = rays.map((r) => [r.slice(0, 3), r.slice(3)]);
put("raio 5-50 m", {
	"js enxuto": best(rays.length, () => {
		for (const r of rays) sink += lean.ray(r[0], r[1], r[2], r[3], r[4], r[5]);
	}),
	js: best(rays.length, () => {
		for (const [a, b] of rr) sink += map.ray(a, b)?.distance ?? 0;
	}),
	wasm: best(rays.length, () => {
		for (const r of rays) sink += w.ray(r[0], r[1], r[2], r[3], r[4], r[5]) + o[0];
	}),
	nativo: best(rays.length, () => {
		for (const r of rays) sink += native.ray(r[0], r[1], r[2], r[3], r[4], r[5], out);
	})
});
const ww = walks.map((r) => r.slice(0, 3));
put("passo do player", {
	"js enxuto": best(walks.length, () => {
		for (const r of walks) lean.walk(r[0], r[1], r[2], r[3], r[4], out);
	}),
	js: best(walks.length, () => {
		walks.forEach((r, i) => sink += map.walk(ww[i], r[3], r[4]).at[2]);
	}),
	wasm: best(walks.length, () => {
		for (const r of walks) sink += w.walk(r[0], r[1], r[2], r[3], r[4]) + o[2];
	}),
	nativo: best(walks.length, () => {
		for (const r of walks) sink += native.walk(r[0], r[1], r[2], r[3], r[4], out);
	})
});
const N = 2e5;
put("so a ida e volta", {
	js: 0,
	wasm: best(N, () => {
		for (let i = 0; i < N; i++) sink += w.nada(i);
	}),
	nativo: best(N, () => {
		for (let i = 0; i < N; i++) sink += native.nada(i);
	})
});
{
	const child = spawn(join(here, process.platform === "win32" ? "eco.exe" : "eco"));
	const [port] = await once(child.stdout, "data");
	const s = connect(Number(String(port)), "127.0.0.1");
	s.setNoDelay(true);
	await once(s, "connect");
	const b = Buffer.alloc(40);
	const times = [];
	for (let i = 0; i < 3e3; i++) {
		const t = performance.now();
		const p = once(s, "data");
		s.write(b);
		await p;
		times.push(performance.now() - t);
	}
	times.sort((a, b) => a - b);
	table["so a ida e volta"]["outro processo"] = `${(times[1500] * 1e3).toFixed(0)} us (p99 ${(times[2970] * 1e3).toFixed(0)})`;
	s.destroy();
	child.kill();
}
console.table(table);
const runtime = await LuaRuntime.create(await WebAssembly.compile(readFileSync(wasmLua)));
const CASES = {
	"conta e laço": `local s = 0.0 for i = 1, 5000000 do s = s + (i % 7) * 0.5 end return s`,
	"tabelas": `local t for k = 1, 20 do t = {} for i = 1, 20000 do t[i] = { x = i, y = i * 2 } end local s = 0 for i, v in ipairs(t) do s = s + v.x + v.y end end`,
	"texto": `for i = 1, 60000 do local s = ('%d:%s'):format(i, 'abc') local a = s:upper():find('B', 1, true) .. s:sub(2) end`,
	"funções": `local function f(a, b) return a + b end local s = 0 for i = 1, 3000000 do s = f(s, i) end`,
	"laço que dorme": `local cs = {} for i = 1, 200 do cs[i] = coroutine.create(function() while true do coroutine.yield(0) end end) end for k = 1, 1500 do for i = 1, 200 do coroutine.resume(cs[i]) end end`,
	"chamar native (JS)": `local n = nativa local s = 0 for i = 1, 300000 do s = n(s, 2.0, 3.0) end`
};
const js = (x, y, z) => x + y - z;
const lt = {};
for (const [name, code] of Object.entries(CASES)) {
	const state = runtime.newState({ watchdog: {
		timeoutMs: 5e3,
		killAfterMs: 2e4,
		interval: 5e3
	} });
	state.setGlobal("nativa", state.hostFunction(((args) => [js(args.get(1), args.get(2), args.get(3))])));
	const f = state.load(code, "@bench");
	let a = Infinity;
	let b = Infinity;
	for (let i = 0; i < 4; i++) {
		const t = performance.now();
		state.call(f);
		a = Math.min(a, performance.now() - t);
		b = Math.min(b, native.lua(code, js));
	}
	const r = native.lua(code.replaceAll("nativa", "rust"), js);
	lt[name] = {
		"wasm (hoje)": a.toFixed(1) + " ms",
		nativo: b.toFixed(1) + " ms",
		ganho: (a / b).toFixed(2) + "x",
		...name.includes("native") ? { "native em Rust": r.toFixed(1) + " ms" } : {}
	};
	state.close();
}
console.table(lt);
if (sink === 1) console.log(sink);

//#endregion
export {  };