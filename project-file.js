/**
 * project-file.js - Reads and writes .vforge files.
 *
 * A project file can come from anybody, so nothing in it is trusted: every field is checked, and
 * a file with anything unknown is refused with a plain message. Reading never touches a video.
 *
 * { app, type, version, project, settings, outputName }. Each video in project.media has its full
 * path and one relative to the project file, so a folder with both can be moved.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const projects = require('./public/project');
const { writeSafely } = require('./storage');
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.bmp'];

const ENDING = '.vforge';
const VERSION = 10; // 1: one video. 2: no ratio and picture. 3: only the main layer. 4: no crop. 5: no text. 6: no shapes. 7: no effects. 8: no joins. 9: no images and frame rate. Still opened, and only written again when the user saves
const MAX_BYTES = 20 * 1024 * 1024; // the largest project has about 2 MB, and Steady needs half of one for 40 minutes
const SETTINGS = {
    format: ['mp4', 'avi', 'mkv', 'mov', 'webm', 'flv', '3gp', 'mpeg', 'gif', 'mp3', 'wav', 'aac', 'flac'],
    scale: ['off', '2x', '4x'], model: ['recommended', 'animation', 'best'], look: ['natural', 'balanced', 'sharp'],
    encoder: ['gpu', 'cpu'], resolution: ['source', '3840x2160', '2560x1440', '1920x1080', '1280x720', '854x480'], quality: ['high', 'medium', 'low'],
    deinterlace: [true, false], noise: [true, false], sharpen: [true, false],
};
const FIELDS = {
    file: ['app', 'type', 'version', 'project', 'settings', 'outputName'],
    project: ['version', 'nextId', 'output', 'media', 'layers', 'studies', 'joins'],
    output: ['width', 'height', 'fps', 'pickedSize', 'pickedFps', 'ratio', 'picture'],
    media: ['id', 'path', 'relative', 'name', 'kind', 'duration', 'width', 'height', 'fps', 'frames', 'numbering', 'hasSound', 'size', 'modified',
        'displayWidth', 'displayHeight', 'sampleRate', 'channels', 'layout', 'hdr'],
    layer: ['id', 'type', 'main', 'name', 'muted', 'hidden', 'locked', 'items'],
    item: ['id', 'mediaId', 'inFrame', 'outFrame', 'start', 'in', 'out', 'crop', 'turn', 'effects'],
    look: [...new Set(['video', 'sound'].flatMap(type => Object.keys(projects.LOOKS[type])))], // of a clip outside the main layer
};

/** Of the clips of texts, shapes and drawings. */
const DRAWN_FIELDS = Object.fromEntries(Object.entries(projects.STYLES_OF).map(([type, { keys }]) => [type, ['id', 'inFrame', 'outFrame', 'start', 'in', 'out', ...keys, ...Object.keys(projects.LOOKS[type])]]));

class ProjectError extends Error {} // its message is for the user

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ─── Paths ──────────────────────────────────────────────────────────
/**
 * What a path from a project would touch: 'file', 'network' or null for everything that is not a
 * normal file, such as \\.\ devices. Only looks at the text. Windows takes / for \ too.
 */
function pathKind(file, platform = process.platform) {
    if (typeof file !== 'string' || !file || file.length > 4000 || /[\0-\x1f]/.test(file)) return null;
    if (platform !== 'win32') return !file.startsWith('/') ? null : file.startsWith('//') ? 'network' : 'file';
    const plain = file.replaceAll('/', '\\');
    if (/\\(?:con|prn|aux|nul|com\d|lpt\d) *(?:\.[^\\]*)?$/i.test(plain)) return null;
    if (/^\\\\[?.]\\+(?:GLOBALROOT\\.*)?UNC\\/i.test(plain)) return 'network';
    if (/^\\\\[?.](\\|$)/.test(plain)) return null;
    if (plain.startsWith('\\\\')) return /[:?*"<>|]/.test(plain) ? null : 'network';
    return /^[a-z]:\\/i.test(plain) && !/[:?*"<>|]/.test(plain.slice(2)) ? 'file' : null;
}

/** From the folder of the project to a video, always with /. Empty if there is no such way. */
function relativePath(folder, file) {
    const relative = path.relative(folder, file);
    return !relative || path.isAbsolute(relative) || pathKind(folder) !== pathKind(file) ? '' : relative.replaceAll('\\', '/');
}

/** The other way round, or null. Only text, so nothing is touched. */
function fromRelative(folder, relative) {
    if (!relative || /^[\\/]|[:\0-\x1f]/.test(relative)) return null;
    return path.resolve(folder, relative);
}

// ─── Check ──────────────────────────────────────────────────────────
function onlyKnown(value, fields, what) {
    if (!isObject(value)) throw new ProjectError(`The project file is damaged: ${what} is missing.`);
    const extra = Object.keys(value).find(key => !fields.includes(key));
    if (extra !== undefined) throw new ProjectError(`The project file has something that this version does not know: ${extra.slice(0, 40)}.`);
}

/** The content of a file, checked. Throws a ProjectError. extensions: videos the app can open. */
function check(data, extensions) {
    if (!isObject(data) || data.app !== 'VideoForge' || data.type !== 'project') throw new ProjectError('This is not a VideoForge project.');
    const versions = [data.version, data.project?.version];
    if ((Number.isInteger(versions[0]) && versions[0] > VERSION) || (Number.isInteger(versions[1]) && versions[1] > projects.VERSION)) {
        throw new ProjectError('This project was made with a newer VideoForge. Please update the app to open it. The file was not changed.');
    }
    if (![1, 2, 3, 4, 5, 6, 7, 8, 9, VERSION].includes(versions[0])) throw new ProjectError('The version of this project file is not valid.');
    onlyKnown(data, FIELDS.file, 'its content');
    const { settings, outputName } = data;
    let { project } = data;
    onlyKnown(project, FIELDS.project, 'the edit');
    onlyKnown(project.output, FIELDS.output, 'the output');
    for (const [list, fields, what] of [[project.media, FIELDS.media, 'a video'], [project.layers, FIELDS.layer, 'a layer']]) {
        if (!Array.isArray(list)) throw new ProjectError(`The project file is damaged: ${what} is missing.`);
        for (const entry of list) onlyKnown(entry, fields, what);
    }
    for (const { items, main, type } of project.layers) {
        for (const item of Array.isArray(items) ? items : []) onlyKnown(item, main ? FIELDS.item : DRAWN_FIELDS[type] || [...FIELDS.item, ...FIELDS.look], 'a clip');
    }
    if (project.media.every(isObject)) project = projects.upgrade(project);
    const problem = projects.validate(project, { allowOutside: true }); // see renumber() in project.js
    if (problem) throw new ProjectError(problem);
    const other = project.layers.find(({ type }) => !projects.LOOKS[type]);
    if (other) throw new ProjectError(`This version cannot open the layer ${other.name.slice(0, 40)}.`);

    for (const media of project.media) {
        const { path: file, relative, name, kind, duration, hasSound, size, modified } = media;
        if (!pathKind(file)) throw new ProjectError('The place of a video in the project is not valid.');
        if (typeof relative !== 'string' || relative.length > 4000) throw new ProjectError('The place of a video in the project is not valid.');
        for (const place of [file, relative].filter(Boolean)) {
            if (!extensions.includes(path.extname(place).toLowerCase())) throw new ProjectError('The project names a file that is not a video.');
            if (IMAGE_EXTS.includes(path.extname(place).toLowerCase()) !== (kind === 'image')) throw new ProjectError('A file in the project has the wrong kind.');
        }
        if (!['video', 'sound', 'image'].includes(kind) || typeof hasSound !== 'boolean' || name.length > 300 || ![duration, size, modified].every(value => Number.isFinite(value) && value >= 0)) {
            throw new ProjectError('A video in the project is not valid.');
        }
    }
    const ids = [...project.layers, ...project.layers.flatMap(layer => layer.items), ...project.media].map(({ id }) => id);
    if (!ids.every(id => /^[a-z]\d{1,9}$/.test(id)) || new Set(ids).size !== ids.length) throw new ProjectError('An id in the project is not valid.');
    if (project.nextId <= Math.max(...ids.map(id => Number(id.slice(1))))) throw new ProjectError('The project is damaged.'); // the next clip would get a used id

    onlyKnown(settings, [...Object.keys(SETTINGS), 'frameRate'], 'the export settings');
    const { frameRate = 'source' } = settings; // older projects have none
    if (frameRate !== 'source' && !projects.isExportRate(frameRate)) throw new ProjectError('An export setting in the project is not valid: frameRate.');
    for (const [name, values] of Object.entries(SETTINGS)) if (!values.includes(settings[name])) throw new ProjectError(`An export setting in the project is not valid: ${name}.`);
    if (typeof outputName !== 'string' || outputName.length > 300) throw new ProjectError('The name of the export is not valid.');
    return { project: projects.normalize(project), settings: { ...settings, frameRate }, outputName };
}

// ─── Read and write ─────────────────────────────────────────────────
/** Resolves to { content, hash }. Throws a ProjectError. Never changes anything. */
async function read(file, extensions) {
    let text;
    try {
        const stat = await fs.promises.stat(file);
        if (!stat.isFile()) throw new ProjectError('This is not a file.');
        if (stat.size > MAX_BYTES) throw new ProjectError('This file is too large to be a VideoForge project.');
        text = await fs.promises.readFile(file, 'utf8');
    } catch (err) {
        if (err instanceof ProjectError) throw err;
        throw new ProjectError(err.code === 'ENOENT' ? 'The project file was moved or deleted.' : 'The project file cannot be read.');
    }
    let data;
    try {
        data = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (err) {
        throw new ProjectError('The project file is damaged and cannot be read.');
    }
    return { content: check(data, extensions), hash: hash(text) };
}

const toText = ({ project, settings, outputName }) => JSON.stringify({ app: 'VideoForge', type: 'project', version: VERSION, project, settings, outputName }, null, 1);

/** The hash of a file as it is now, or null if there is none. */
function hashOf(file) {
    if (!fs.existsSync(file)) return null;
    return hash(fs.readFileSync(file, 'utf8'));
}

/** May this file be replaced? Only a project may. Returns a message, or null. */
function whyNotReplace(file) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    const name = path.basename(file);
    const other = `${name} is not a VideoForge project, so it was not replaced. Please choose another name.`;
    if (!stat.isFile() || stat.size > MAX_BYTES || path.extname(file).toLowerCase() !== ENDING) return other;
    try {
        const { app, type, version } = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        if (app !== 'VideoForge' || type !== 'project') return other;
        return version > VERSION ? `${name} was made with a newer VideoForge, so it was not replaced. Please choose another name.` : null;
    } catch (e) {
        return other;
    }
}

const withEnding = (file) => (path.extname(file).toLowerCase() === ENDING ? file : file + ENDING);

/** Returns the hash of what was written. */
function write(file, content) {
    if (path.extname(file).toLowerCase() !== ENDING) throw new Error('A project must end in .vforge');
    const text = toText(content);
    if (fs.existsSync(file)) fs.accessSync(file, fs.constants.W_OK); // a file that is read-only stays as it is
    writeSafely(file, text);
    return hash(text);
}

module.exports = { ENDING, VERSION, MAX_BYTES, ProjectError, pathKind, relativePath, fromRelative, check, read, write, toText, hashOf, whyNotReplace, withEnding };
