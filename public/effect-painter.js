/**
 * effect-painter.js - Shows the effects of a clip in the player. What they do is decided in effects.js.
 *
 * The graphics card reads the same table as FFmpeg, in the same way. Before it is used, it has to give the right colours for
 * a small test picture. If it cannot, or stops working, the processor does the same work, only slower. onSlow() says so.
 */
class EffectPainter {
    static VERTEX = `#version 300 es
        void main() { gl_Position = vec4(vec2(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1), 0, 1); }`;

    static FRAGMENT = `#version 300 es
        precision highp float; precision highp sampler3D;
        uniform sampler2D picture; uniform sampler3D table;
        uniform vec2 size, whole; uniform vec4 part; // size: of the result. whole: of the original. part: what is seen of it, 0 to 1
        uniform vec4 move; uniform float zoom, sharp, dark; uniform bool colours, sideways, moves;
        out vec4 result;
        vec3 at(vec2 place) {
            vec2 uv = part.xy + place / size * part.zw;
            if (moves) {
                vec2 d = (uv - 0.5) * whole;
                uv = 0.5 + (mat2(move.z, -move.w, move.w, move.z) * d * zoom - move.xy) / whole;
            }
            return texture(picture, uv).rgb;
        }
        vec3 entry(ivec3 i) { return texelFetch(table, i, 0).rgb; }
        vec3 look(vec2 place) {
            vec3 c = at(place);
            if (!colours) return c;
            vec3 p = c * ${VideoForgeEffects.SIZE - 1}.0;
            ivec3 i = min(ivec3(p), ivec3(${VideoForgeEffects.SIZE - 2}));
            vec3 d = p - vec3(i);
            ivec3 a, b; vec3 s; // the way from the darkest corner to the brightest one, along the largest part first
            if (d.x > d.y) {
                if (d.y > d.z) { a = ivec3(1, 0, 0); b = ivec3(1, 1, 0); s = d.xyz; }
                else if (d.x > d.z) { a = ivec3(1, 0, 0); b = ivec3(1, 0, 1); s = d.xzy; }
                else { a = ivec3(0, 0, 1); b = ivec3(1, 0, 1); s = d.zxy; }
            } else if (d.z > d.y) { a = ivec3(0, 0, 1); b = ivec3(0, 1, 1); s = d.zyx; }
            else if (d.z > d.x) { a = ivec3(0, 1, 0); b = ivec3(0, 1, 1); s = d.yzx; }
            else { a = ivec3(0, 1, 0); b = ivec3(1, 1, 0); s = d.yxz; }
            return (1.0 - s.x) * entry(i) + (s.x - s.y) * entry(i + a) + (s.y - s.z) * entry(i + b) + s.z * entry(i + 1);
        }
        void main() {
            vec2 place = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
            vec3 c = look(place);
            if (sharp > 0.0) {
                vec3 soft = c * 4.0;
                for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) if (x != 0 || y != 0) soft += look(clamp(place + vec2(x, y), vec2(0.5), size - 0.5)) * float((2 - abs(x)) * (2 - abs(y)));
                c = clamp(c + (c - soft / 16.0) * sharp, 0.0, 1.0);
            }
            float along = sideways ? place.x / size.x : place.y / size.y;
            float solid = moves ? 1.0 : texture(picture, part.xy + place / size * part.zw).a; // less than 1 only in some pictures
            result = vec4(c * (1.0 - dark * (0.5 - 0.5 * cos(6.283185307 * ${VideoForgeEffects.LINES}.0 * along))) * solid, solid);
        }`;

    static onSlow = () => {};
    static slow = null;      // why the processor has to do it, or null
    static card = undefined; // { gl, canvas, uniforms, picture, tables } or null
    static own = null;       // the canvas for the processor

    static open() {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, premultipliedAlpha: true, preserveDrawingBuffer: false });
        if (!gl) throw new Error('there is no WebGL');
        const program = gl.createProgram();
        for (const [type, text] of [[gl.VERTEX_SHADER, this.VERTEX], [gl.FRAGMENT_SHADER, this.FRAGMENT]]) {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, text);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || 'the program was refused');
            gl.attachShader(program, shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'the program was refused');
        gl.useProgram(program);
        const uniforms = Object.fromEntries(['picture', 'table', 'size', 'whole', 'part', 'move', 'zoom', 'sharp', 'dark', 'colours', 'sideways', 'moves'].map(name => [name, gl.getUniformLocation(program, name)]));
        const picture = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, picture);
        for (const [name, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, name, value);
        gl.uniform1i(uniforms.picture, 0);
        gl.uniform1i(uniforms.table, 1);
        const card = { gl, canvas, uniforms, picture, tables: new Map() };
        canvas.addEventListener('webglcontextlost', () => { if (this.card === card) this.useProcessor('the graphics card stopped'); });
        return card;
    }

    static useProcessor(why) {
        const isNew = this.slow === null;
        this.card = null;
        this.slow = why;
        console.warn(`[Effects] The processor draws them: ${why}`);
        if (isNew) this.onSlow();
    }

    /** Is the graphics card there, and does it give the right colours? */
    static ready() {
        if (this.card !== undefined) return this.card;
        try {
            this.card = this.open();
            this.check(this.card);
        } catch (err) {
            this.useProcessor(err.message);
        }
        return this.card;
    }

    static check(card) {
        const { gl } = card;
        const side = 16;
        const canvas = new OffscreenCanvas(side, side);
        const data = new ImageData(side, side);
        for (let i = 0; i < side * side; i++) data.data.set([i * 37 % 256, i * 91 % 256, i * 151 % 256, 255], i * 4);
        canvas.getContext('2d').putImageData(data, 0, 0);
        const fx = { light: [20, 15, 30], look: ['warm', 60] };
        this.drawOnCard(card, canvas, { x: 0, y: 0, width: 1, height: 1 }, 0, { fx }, side, side);
        const got = new Uint8Array(side * side * 4);
        gl.readPixels(0, 0, side, side, gl.RGBA, gl.UNSIGNED_BYTE, got);
        const wanted = new Uint8ClampedArray(3);
        const table = VideoForgeEffects.tableOf(fx);
        for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
            const [from, to] = [(y * side + x) * 4, ((side - 1 - y) * side + x) * 4]; // the rows come from below
            VideoForgeEffects.lookUp(table, data.data[from], data.data[from + 1], data.data[from + 2], wanted, 0);
            if ([0, 1, 2].some(k => Math.abs(wanted[k] - got[to + k]) > 3)) throw new Error('the graphics card gives other colours');
        }
        if (gl.getError() !== gl.NO_ERROR) throw new Error('the graphics card reports an error');
    }

    static useTable({ gl, tables }, fx) {
        const values = VideoForgeEffects.tableOf(fx);
        gl.activeTexture(gl.TEXTURE1);
        const known = tables.get(values);
        if (known) return gl.bindTexture(gl.TEXTURE_3D, known);
        if (tables.size >= 12) {
            const [oldest, texture] = tables.entries().next().value;
            gl.deleteTexture(texture);
            tables.delete(oldest);
        }
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_3D, texture);
        const { SIZE } = VideoForgeEffects;
        const four = new Float32Array(SIZE ** 3 * 4);
        for (let i = 0, j = 0; i < values.length; i += 3, j += 4) { four[j] = values[i]; four[j + 1] = values[i + 1]; four[j + 2] = values[i + 2]; }
        gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA32F, SIZE, SIZE, SIZE);
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, SIZE, SIZE, SIZE, gl.RGBA, gl.FLOAT, four);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        tables.set(values, texture);
        return null;
    }

    static drawOnCard(card, picture, part, turn, { fx, steady, frame }, width, height) {
        const { gl, canvas, uniforms: u } = card;
        const E = VideoForgeEffects;
        if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
        gl.viewport(0, 0, width, height);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, card.picture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, picture);
        const colours = E.hasColours(fx);
        if (colours) this.useTable(card, fx);
        const still = fx.steady && steady ? E.steadyAt(steady, fx.steady.strength, frame) : null;
        gl.uniform2f(u.size, width, height);
        gl.uniform4f(u.part, part.x, part.y, part.width, part.height);
        gl.uniform1i(u.moves, still ? 1 : 0);
        if (still) {
            gl.uniform2f(u.whole, steady.width, steady.height);
            gl.uniform4f(u.move, still.x, still.y, Math.cos(still.angle), Math.sin(still.angle));
            gl.uniform1f(u.zoom, still.zoom);
        }
        gl.uniform1f(u.sharp, E.sharpnessOf(fx));
        gl.uniform1f(u.dark, E.linesOf(fx));
        gl.uniform1i(u.colours, colours ? 1 : 0);
        gl.uniform1i(u.sideways, turn % 180 ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return canvas;
    }

    /** The same with the processor. */
    static drawSlowly(picture, part, turn, { fx, steady, frame }, width, height) {
        const E = VideoForgeEffects;
        this.own ??= document.createElement('canvas');
        const canvas = this.own;
        if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
        const pen = canvas.getContext('2d', { willReadFrequently: true });
        pen.clearRect(0, 0, width, height);
        const [wide, high] = [width / part.width, height / part.height]; // of the whole picture
        pen.save();
        pen.translate(-part.x * wide, -part.y * high);
        if (fx.steady && steady) {
            const { x, y, angle, zoom } = E.steadyAt(steady, fx.steady.strength, frame);
            pen.scale(wide / steady.width, high / steady.height);
            pen.translate(steady.width / 2, steady.height / 2);
            pen.scale(1 / zoom, 1 / zoom);
            pen.rotate(angle);
            pen.translate(x - steady.width / 2, y - steady.height / 2);
            pen.drawImage(picture, 0, 0, steady.width, steady.height);
        } else pen.drawImage(picture, 0, 0, wide, high);
        pen.restore();
        const image = pen.getImageData(0, 0, width, height);
        this.change(image, fx, turn);
        pen.putImageData(image, 0, 0);
        return canvas;
    }

    /** Colours, sharpness and lines, in the pixels themselves. Also for the small pictures in the Effects panel. */
    static change({ data, width, height }, fx, turn = 0) {
        const E = VideoForgeEffects;
        if (E.hasColours(fx)) {
            const table = E.tableOf(fx);
            for (let i = 0; i < data.length; i += 4) E.lookUp(table, data[i], data[i + 1], data[i + 2], data, i);
        }
        const sharp = E.sharpnessOf(fx);
        if (sharp) {
            const from = data.slice();
            const row = width * 4;
            for (let y = 0, i = 0; y < height; y++) {
                const [up, down] = [y ? -row : 0, y < height - 1 ? row : 0];
                for (let x = 0; x < width; x++, i += 4) {
                    const [left, right] = [x ? -4 : 0, x < width - 1 ? 4 : 0];
                    for (let k = i; k < i + 3; k++) {
                        const soft = (4 * from[k] + 2 * (from[k + up] + from[k + down] + from[k + left] + from[k + right]) + from[k + up + left] + from[k + up + right] + from[k + down + left] + from[k + down + right]) / 16;
                        data[k] = from[k] + (from[k] - soft) * sharp;
                    }
                }
            }
        }
        const dark = E.linesOf(fx);
        if (dark) for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) {
            const light = E.lineAt(turn % 180 ? (x + 0.5) / width : (y + 0.5) / height, dark);
            data[i] *= light; data[i + 1] *= light; data[i + 2] *= light;
        }
    }

    /**
     * What is seen of a picture, with its effects and not turned yet: a canvas that is only right until the next call.
     * view: see cut-player.js. effect: { fx: see active() in effects.js, steady: its study, frame: the number in the file }.
     */
    static paint(picture, view, effect) {
        const part = view?.part || { x: 0, y: 0, width: 1, height: 1 };
        const turn = view?.turn || 0;
        const width = Math.max(1, Math.round(part.width * (picture.displayWidth ?? picture.width)));
        const height = Math.max(1, Math.round(part.height * (picture.displayHeight ?? picture.height)));
        const card = this.ready();
        if (card) {
            try {
                const canvas = this.drawOnCard(card, picture, part, turn, effect, width, height);
                if (!card.gl.isContextLost()) return canvas;
                this.useProcessor('the graphics card stopped');
            } catch (err) {
                this.useProcessor(err.message);
            }
        }
        return this.drawSlowly(picture, part, turn, effect, width, height);
    }
}
