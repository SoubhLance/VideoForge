// Desktop startup screen. main.js opens the app when this is done and the server is ready.
const video = document.getElementById('startupVideo');
const done = () => window.videoforge.splashDone();

video.addEventListener('ended', done);
video.addEventListener('error', done);
window.addEventListener('pointerdown', done);
window.addEventListener('keydown', done);
setTimeout(done, 10000); // in case the video never plays
