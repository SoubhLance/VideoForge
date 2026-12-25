// Desktop startup screen. main.js opens the app when this is done and the server is ready.
const LENGTH_MS = 3100; // when the last movement in splash.css ends
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches; // nothing moves, so leave sooner

document.getElementById('version').textContent = new URLSearchParams(location.search).get('version');

const done = () => window.videoforge.splashDone();
setTimeout(done, calm ? 1000 : LENGTH_MS);

/** Jump to the last frame, which stays until the app is ready. */
function skip() {
    document.getAnimations().forEach(animation => animation.finish());
    done();
}
window.addEventListener('pointerdown', skip);
window.addEventListener('keydown', skip);
