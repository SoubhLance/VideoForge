/**
 * preview.js - Can the player open a file directly, or does it need a short clip?
 */
const CLIP_SECONDS = 30;

const VIDEO_CODECS = ['h264', 'vp8', 'vp9', 'av1'];
const AUDIO_CODECS = ['aac', 'mp3', 'opus', 'vorbis', 'flac'];
const PIXEL_FORMATS = ['yuv420p', 'yuvj420p'];
const CONTAINERS = {
    mp4: 'video/mp4', // also MOV, M4A and 3GP
    webm: 'video/webm', // also MKV
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    aac: 'audio/aac',
    flac: 'audio/flac',
};

/** The MIME type if Chromium can play the file as it is, otherwise null. */
function directPlayType({ format, streams }) {
    const container = String(format.format_name).split(',').find(name => CONTAINERS[name]);
    if (!container) return null;

    const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const audio = streams.find(s => s.codec_type === 'audio');
    if (video && !(VIDEO_CODECS.includes(video.codec_name) && PIXEL_FORMATS.includes(video.pix_fmt))) return null;
    if (audio && !AUDIO_CODECS.includes(audio.codec_name) && !(container === 'wav' && audio.codec_name.startsWith('pcm_'))) return null;
    return video || audio ? CONTAINERS[container] : null;
}

/** FFmpeg options for the short clip: small, square pixels, stereo sound. */
const CLIP_OPTIONS = [
    '-t', `${CLIP_SECONDS}`,
    '-map', '0:v:0?', '-map', '0:a:0?',
    '-vf', "scale=640:'trunc(640/dar/2)*2',setsar=1",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
    '-movflags', '+faststart',
];

module.exports = { CLIP_SECONDS, CLIP_OPTIONS, directPlayType };
