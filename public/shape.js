/**
 * shape.js - Draws shapes and drawings, and what they share with texts: the paints, the shadow and the opacity.
 * The player and the export both use only this, so they always show the same. Everything is measured from the frame.
 *
 * A blur box is no picture. The player hides what is below it with blur(), and the export does the same with the
 * same number of blocks, see placeBlur() in project.js and blur.js.
 */
const VideoForgeShape = (() => {
    const LINE = 0.002;    // of the shorter side of the frame, for one step of Thickness
    const SOFT = 0.0017;   // the same for Softness
    const HEAD = 0.62;     // height of the shaft of an arrow that is left out, and its head is as long as it is high
    const LONGEST_HEAD = 0.6; // of an arrow

    // ─── Paints ─────────────────────────────────────────────────────
    const isSeen = (paint) => Boolean(paint) && !paint.hidden && paint.opacity > 0;
    const colourOf = ({ color, opacity }, own = color) => `rgb(${[1, 3, 5].map(i => parseInt(own.slice(i, i + 2), 16)).join(' ')} / ${opacity}%)`;

    /** Half of the way of a gradient across a box: { x, y }. 0 is upwards and 180 downwards, as in CSS. */
    function wayOf({ turn }, width, height) {
        const angle = turn * Math.PI / 180;
        const [dx, dy] = [Math.sin(angle), -Math.cos(angle)];
        const half = (Math.abs(width * dx) + Math.abs(height * dy)) / 2;
        return { x: dx * half, y: dy * half };
    }

    /** One colour, or two from one side to the other. The middle is at 0, 0. */
    function fillOf(pen, fill, width, height) {
        if (!fill.to) return colourOf(fill);
        const { x, y } = wayOf(fill, width, height);
        const gradient = pen.createLinearGradient(-x, -y, x, y);
        gradient.addColorStop(0, colourOf(fill));
        gradient.addColorStop(1, colourOf(fill, fill.to));
        return gradient;
    }

    // ─── A picture in the frame ─────────────────────────────────────
    /**
     * Draw something with its middle at 0, 0: { canvas, left, top }, only as large as it has to be, or null if nothing
     * is seen of it in the frame. frame.shown: the frame as people see it, if its pixels are not square.
     * at: { x, y, angle, wide, high: how far it reaches, blur: of its shadow }. front: what has the shadow. back: lies below it.
     */
    function compose({ shadow, opacity }, frame, at, front, back = () => {}) {
        const shown = frame.shown || frame;
        const angle = at.angle * Math.PI / 180;
        const [cos, sin] = [Math.abs(Math.cos(angle)), Math.abs(Math.sin(angle))];
        const blur = isSeen(shadow) ? at.blur : 0;
        const [halfWidth, halfHeight] = [at.wide * cos + at.high * sin + blur * 3, at.wide * sin + at.high * cos + blur * 3.4];
        const left = Math.max(0, Math.floor(at.x - halfWidth));
        const top = Math.max(0, Math.floor(at.y - halfHeight));
        const right = Math.min(shown.width, Math.ceil(at.x + halfWidth));
        const bottom = Math.min(shown.height, Math.ceil(at.y + halfHeight));
        if (right <= left || bottom <= top) return null;

        const sheet = () => {
            const canvas = new OffscreenCanvas(right - left, bottom - top);
            const pen = canvas.getContext('2d');
            pen.translate(at.x - left, at.y - top);
            pen.rotate(angle);
            Object.assign(pen, { lineJoin: 'round', lineCap: 'round' });
            return { canvas, pen };
        };
        const own = sheet();
        front(own.pen);
        const all = sheet();
        const { pen } = all;
        back(pen);
        pen.resetTransform();
        if (isSeen(shadow)) pen.filter = `drop-shadow(0 ${blur / 3}px ${blur}px ${colourOf(shadow)})`;
        pen.drawImage(own.canvas, 0, 0);
        pen.filter = 'none';
        if (opacity < 100) { // of everything together
            pen.globalCompositeOperation = 'destination-in';
            pen.fillStyle = `rgb(0 0 0 / ${opacity}%)`;
            pen.fillRect(0, 0, all.canvas.width, all.canvas.height);
        }
        if (shown.width === frame.width) return { canvas: all.canvas, left, top };

        const across = frame.width / shown.width;
        const [from, to] = [Math.floor(left * across), Math.min(frame.width, Math.ceil(right * across))];
        const narrow = new OffscreenCanvas(to - from, bottom - top);
        const other = narrow.getContext('2d');
        other.imageSmoothingQuality = 'high';
        other.drawImage(all.canvas, left * across - from, 0, (right - left) * across, bottom - top);
        return { canvas: narrow, left: from, top };
    }

    // ─── Shapes and drawings ────────────────────────────────────────
    /** Where it is, in pixels: { x, y: its middle, width, height, angle }. */
    const layout = ({ x, y, w, h, angle }, { width, height }) => ({ x: width * x / 100, y: height * y / 100, width: width * w / 100, height: height * h / 100, angle });

    const PATHS = {
        box: (pen, w, h, { round }) => pen.roundRect(-w / 2, -h / 2, w, h, round / 100 * Math.min(w, h) / 2),
        circle: (pen, w, h) => pen.ellipse(0, 0, w / 2, h / 2, 0, 0, 2 * Math.PI),
        arrow(pen, w, h) {
            const [tip, neck, shaft] = [w / 2, w / 2 - Math.min(h, w * LONGEST_HEAD), h * (1 - HEAD) / 2];
            for (const [i, point] of [[-w / 2, -shaft], [neck, -shaft], [neck, -h / 2], [tip, 0], [neck, h / 2], [neck, shaft], [-w / 2, shaft]].entries()) pen[i ? 'lineTo' : 'moveTo'](...point);
            pen.closePath();
        },
    };

    /** The strokes of the pen, as soft curves. A single point is a dot. */
    function drawStrokes(pen, strokes, w, h) {
        const { SPAN } = VideoForgeProject;
        for (const points of strokes) {
            const at = (i) => [(points[2 * i] / SPAN - 0.5) * w, (points[2 * i + 1] / SPAN - 0.5) * h];
            const last = points.length / 2 - 1;
            pen.beginPath();
            pen.moveTo(...at(0));
            for (let i = 1; i < last; i++) {
                const [point, next] = [at(i), at(i + 1)];
                pen.quadraticCurveTo(...point, (point[0] + next[0]) / 2, (point[1] + next[1]) / 2);
            }
            pen.lineTo(...at(last));
            pen.stroke();
        }
    }

    function draw(item, frame) {
        const shown = frame.shown || frame;
        const place = layout(item, shown);
        const { width, height } = place;
        const side = Math.min(shown.width, shown.height);
        const { fill, outline } = item;
        const line = isSeen(outline) ? outline.width * LINE * side : 0;
        const reach = { wide: width / 2 + line, high: height / 2 + line, blur: item.shadow ? item.shadow.soft * SOFT * side : 0 };
        return compose(item, frame, { ...place, ...reach }, (pen) => {
            if (line) Object.assign(pen, { lineWidth: line, strokeStyle: colourOf(outline) });
            if (item.strokes) return line && drawStrokes(pen, item.strokes, width, height);
            pen.beginPath();
            PATHS[item.shape](pen, width, height, item);
            if (isSeen(fill)) {
                pen.fillStyle = fillOf(pen, fill, width, height);
                pen.fill();
            }
            if (line) pen.stroke();
        });
    }

    // ─── Blur boxes in the player ───────────────────────────────────
    const steps = [];
    /** A canvas that is used again and again. */
    function sheetOf(i, width, height) {
        steps[i] ||= document.createElement('canvas');
        if (steps[i].width !== width || steps[i].height !== height) Object.assign(steps[i], { width, height });
        const pen = steps[i].getContext('2d');
        pen.imageSmoothingQuality = 'low'; // so half the size is the exact average of four pixels
        pen.globalCompositeOperation = 'copy';
        return pen;
    }

    /** Hide what is already on the canvas: average large blocks, then make them soft. */
    function blur(pen, item) {
        const { canvas } = pen;
        const place = VideoForgeProject.placeBlur(canvas, item);
        if (!place) return;
        const { left, top, width, height, columns, rows, corners } = place;
        const times = (length, count) => { let n = 0; while (count * 2 ** (n + 1) <= length) n++; return n; };
        let [x, y] = [times(width, columns), times(height, rows)];
        let size = [columns * 2 ** x, rows * 2 ** y];
        let from = [canvas, left, top, width, height];
        for (let i = 0; ; i ^= 1) {
            const sheet = sheetOf(i, ...size);
            sheet.drawImage(...from, 0, 0, ...size);
            from = [sheet.canvas, 0, 0, ...size];
            if (!x && !y) break;
            size = [columns * 2 ** (x = Math.max(0, x - 1)), rows * 2 ** (y = Math.max(0, y - 1))];
        }
        pen.save();
        if (corners) {
            pen.beginPath();
            for (const [i, corner] of corners.entries()) pen[i ? 'lineTo' : 'moveTo'](...corner);
            pen.clip();
        }
        pen.imageSmoothingQuality = 'low';
        pen.drawImage(...from, left, top, width, height);
        pen.restore();
    }

    return { isSeen, colourOf, wayOf, fillOf, compose, layout, draw, blur };
})();
