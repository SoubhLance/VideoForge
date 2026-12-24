// Startup loading screen
window.addEventListener('DOMContentLoaded', () => {
    const loader = document.getElementById('appLoader');
    const video = document.getElementById('startupVideo');
    let isDismissed = false;
    let videoEnded = false;
    let appReady = false;
    let videoDuration = 0;

    function checkAndDismiss() {
        // Only dismiss once BOTH the complete video has finished playing AND the app/backend is ready
        if (videoEnded && appReady && !isDismissed) {
            isDismissed = true;
            if (loader) {
                loader.classList.add('fade-out');
                setTimeout(() => {
                    loader.style.display = 'none';
                }, 500);
            }
        }
    }

    function markVideoEnded() {
        if (!videoEnded) {
            videoEnded = true;
            // Pause on the final frame so the splash holds still (not a black frame)
            if (video && !video.paused) {
                video.pause();
            }
            checkAndDismiss();
        }
    }

    if (video) {
        // Ensure we start from the very beginning
        video.currentTime = 0;
        video.muted = true;

        video.addEventListener('loadedmetadata', () => {
            videoDuration = video.duration || 0;
            console.log('[Splash] Video duration:', videoDuration, 'seconds');
            // Ensure start from 0
            if (video.currentTime !== 0) {
                video.currentTime = 0;
            }
        });

        video.addEventListener('canplay', () => {
            console.log('[Splash] Video ready for playback');
        });

        const playPromise = video.play();
        if (playPromise !== undefined) {
            playPromise.catch((err) => {
                console.warn('[Splash] Autoplay blocked, retrying muted:', err);
                video.muted = true;
                video.play().catch(() => {});
            });
        }

        // Primary: video's natural 'ended' event fires when playback reaches the end
        video.addEventListener('ended', () => {
            console.log('[Splash] Video ended event fired');
            markVideoEnded();
        });

        // Backup: if 'ended' doesn't fire, detect end via timeupdate
        video.addEventListener('timeupdate', () => {
            if (videoDuration > 0 && video.currentTime >= videoDuration - 0.05 && !videoEnded) {
                console.log('[Splash] Video reached end via timeupdate');
                markVideoEnded();
            }
        });

        // Handle errors gracefully — don't block the app
        video.addEventListener('error', (e) => {
            console.warn('[Splash] Video error:', e);
            markVideoEnded();
        });

        // Handle stalled/suspended playback
        video.addEventListener('stalled', () => {
            console.warn('[Splash] Video stalled');
        });

    } else {
        videoEnded = true;
    }

    function verifyAppReady() {
        fetch('/api/ai-status')
            .then(res => res.json())
            .then(() => {
                appReady = true;
                checkAndDismiss();
            })
            .catch(() => {
                setTimeout(verifyAppReady, 250);
            });
    }

    window.addEventListener('load', () => {
        verifyAppReady();
    });
});
