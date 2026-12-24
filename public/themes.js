// Theme buttons in the top bar. The server puts the saved theme into the page (see server.js).
const themeButtons = document.querySelectorAll('.theme-btn');

function showTheme(theme) {
    document.documentElement.dataset.theme = theme;
    themeButtons.forEach(btn => btn.setAttribute('aria-pressed', btn.value === theme));
}
showTheme(document.documentElement.dataset.theme);

themeButtons.forEach(btn => btn.addEventListener('click', async () => {
    showTheme(btn.value);
    try {
        const res = await fetch('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ theme: btn.value }),
        });
        if (!res.ok) throw new Error((await res.json()).error);
    } catch (err) {
        showToast(`The theme could not be saved: ${err.message}`);
    }
}));
