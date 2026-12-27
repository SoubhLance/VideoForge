/**
 * fonts.js - The fonts for text. They come with the app, and nothing is ever loaded from the internet or taken from Windows.
 *
 * files: the ways the font exists besides regular. weight: what one file can do.
 * letters: which letters all its files have, as ranges: the gap in front of a range, and how many follow its first letter.
 * Poppins would draw Hindi digits as 0 to 9, so they are left out of its letters and come from the next font.
 * The table is checked against the files in test/text.test.js.
 */
const VideoForgeFonts = (() => {
    const FONTS = {
        hankengrotesk: { name: 'Hanken Grotesk', weight: '100 900', files: ['', 'italic'], letters: 'w.2m y.66 h 3 b 3.1 e.1 t.7 i.1 3.1 f.5 p.3 n.1 4 y p 2c.1 h.5 o.1 a.4 2.6 3 3 9 8 3.2 d.3 1o.1 9 6.1 2 d l j 4 57k.1 z.1 1n.5 p 2.2h 7u.2 3.2 2.2 2.3 2.1 a.1 8.1 a 1c 1j.1 5 2.1 4 5 2h c 4 1h.3 1e 2 34 3.1 9 2.1 3 5 4 d t o 4.1 o5 1647.1' },
        inter: { name: 'Inter', weight: '100 900', files: ['', 'italic'], letters: '0 w.2m y.c 2.4a 2.3d 2.3z 2.11 3.6 2.a 2.i 2.2m 2.4 2 3 4 2 6 8 3.2 4 b.1 a.1 3.15 5.2 4.5 5.6 2 2.j 2.1g 5.1 j.6 3.1 2.3h 7.t 3.2n 1c 1sg 2wx d e 14 4.2 4 2.1 2 4.2 3 7.3 1j 4 r 4.1i 7.4f 2.3c 3.5 3.11 3.5 3.7 2 2 2 2.u 3.1g 2.e 2.d 3.5 2.i 3.2 2.8 2.b 5.n 8.12 2 8 h.1 3.q 2.c 4.f 2.4 3.2 2.3 s.3 a 8 g.1 2 2.1 3 a 3.1 7.4 4 4.1 3 4 9 i 3.1b 4.3 3 7.9 g.1 6.1 2.2 5.1 l 2 2 a.1 5.1 2 3 o 3.1 9 2.1 8 4 d b i o 4.1 1c.3 2z.2 j d.2 4 2d 7 4 1v.1 2c 1p.8 26.p r 52.2 8 8.1 3.1 3.3 3.1 3.3 3.1 4 n 9 h 5.1 1i 11 4 1n 37 4 1r e s.8 2v 6.5 7t 85 5q c.1 9 8 9k 3 ao p nt3 9s 8f atu 2.15 w.j c.2b b.4 g.a d.2 h 3.1 2.3 2.2 4.1 9.1 2 6.1g 5 2o f.d 2.43 7.2p 279.6 2.1 2.6 2 3 6.14 2.1p 3.27 2.9 1k2 1mk 1bu8.q x.1 1d1 2' },
        roboto: { name: 'Roboto', weight: '100 900', files: ['', 'italic'], letters: '2 b j.2m y.67 g 3 e.1 e.1 1s a.5 p.3 s y 2r a.1 2 f.5 m d.1 2 6 6 k 2p.6 2 2.j 2.17 3.1 4 16.3q 2.3v 4x9.1 1p.1 1t.5 p 2.2h 2c 4z.b 5.1 2.2 2.7 2.2 3.2 9 2.1 6.1 2 8 18 4.q l.1 2.6 5 8.1 2.1 4 1w e 3 c 4 8 19.3 4k 4 9 2.1 8 4 d t o 4.1 mz 16.1 4 13jm.1 1q9 u6.3 sb 71.1' },
        opensans: { name: 'Open Sans', weight: '300 800', files: ['', 'italic'], letters: 'd j.2m y.67 j e.1 e.1 1m.3 3 a.5 p.3 s y 2r a.1 2 f.5 m d.4 2.6 3 3 h 3.2 2k.6 2 2.j 2.17 3.1 4 16.3q 2.3v 4d.e 3.1 5 9.q 4ra.1 1p.1 1t.5 p 2.2h 2c 41 y.b 8.2 2.7 2.2 4 a 2.1 6.1 2 8 18 4.6 2.e 2.2 7.7 7.1 3 3.2 2h e 3 a 2 4 8 19.3 4k 4 9 2.1 3 5 4 d t o 4.1 o5 pnt.2 pq fql.4 12.c 2.4 2 2.1 2.1 2.5 qc 71.1' },
        montserrat: { name: 'Montserrat', weight: '100 900', files: ['', 'italic'], letters: 'd j.2m y.c 2.5x 3.6 2.6 2.b 3.2 3 3.d 7.1h 3.14 2.1 3.d 4 3.4 3.g 2.1 2.3 2.1 3.1 3.3 2.4 3 2.1 2.1 8.1 2 3 4.5 2 4 2.1 3 5 j 7.a 5.6 b.6 f 2 d.1 4.4 2.7 2.4 2 6 5 3.6 4.5 2.4 n 9 4.1 2 2.1 1e 7 c 2 i.1 4 7 1l.2n 3.1 7.1 7.3 l.39 h.3 7.3 7.5 5.1 4qz 9 6 2 7.1 5 3 w 2.1 j j i 5 4 5.6 1i.4b 3 2.2h 7i.4 5 2.3 3.2 2.2 2.2 4 a 2.1 6.1 a e u.1 3.5 6.a o 2.1 2.1 2 2.3 3.1 2.1 3.2 2.1 2 2c 3 c 4 4.1 3 m f.1 7.3 11.1 c.9 2x 3.1 9 2.1 3 4.1 4 d t o 4.1 gh q 5s.1 h.1 3.1 5.1 3.1 5.1 3 2 f0.1 vr.6 7.2 3.1 o84.3 c.1 p.1 20.4 5.1 l.3 2.1 3.8 e.1 3.2 d.2 on fqm.1' },
        poppins: { name: 'Poppins', weight: '400', files: ['', 'bold', 'bold-italic', 'italic'], letters: 'd j.2m y.2v 3.h 3.5 5.9 5.1 2.f 4.f 3.7 3.m h 3 2y.1 r.3 1q 2r a.1 2 f.5 6b 11d.2 2.8 2.2 2.l 2.9 2.4 3.9 2.2 2.2 3 8.6 2.5 b 2 45q.5 1j.1 1h.1 5.1 7n.1 6.1 4.2 2.2 2.2 4 a 9.1 a 2s 4 d.1 3 2e f 4 8 5w 4 9 2.1 3 4.1 4 d t o 4.1 o5 2 1645.1' },
        playfairdisplay: { name: 'Playfair Display', weight: '400 900', files: ['', 'italic'], letters: 'd j.2m y.k 2.5l g 3 e.1 e.1 7 m.1 5.1 g.5 5.1 5.1 9.1 p.3 3.1 o y 1l 15.1 a.1 h.5 z.4 2.6 n 3.2 d 2.1 2k l j 4 1s.2n 3.1 7.1 11.3 3.1 3.1 7.1 b.3 9.1 e.1 e.1 f.1 51z.5 p 2.2h 7k 7 3.1 4.2 2.2 2.2 4 a 2.1 6.1 a e 2i d 24 h c 8.1 14.1 1o.4 2.3 2x d 2.1 8 4 d t o 4.1 mz.1 15 1647.1' },
        merriweather: { name: 'Merriweather', weight: '300 900', files: ['', 'italic'], letters: 'w.2m y.c 2.4a 2.1l 3.6 2.6 2.b 3.2 3 3.d 7.1h 3.14 2.1 3.d 4 3.4 3.g 2.1 2.3 2.1 4 3.3 2.4 3 2.1 2.1 8.1 2 3 4.5 2 4 2.1 3 5 j 7.a 5.6 b.6 f 2 d.1 4.4 2.7 2.4 2 6 5 3.6 4.5 2.4 w 4.1 2 2.1 1e 7.1 b 2 i.1 4 7 1l.2v 3.1 3.1 3.7 7.2 6.3v 7.3 7.5 5.1 2o 1ps 2x2 1h 9 6 2 2 5.1 5 3 w 2.1 j j i 5 4 5.6 1i.4b 3 2.2h 7b.d 3.6 2.6 2.3 3.1 8.1 2.2 5.1 2 6 2 6 8 u.1 3.5 6.a o.d 3.1 2.1 3.2 2.3 1t.1 4.1 d 3.1 b 4 8 m c.6 2.6 11.1 c.9 2x 3.1 9 2.1 3 4.1 4 d b i o 4.3 4w bj q 5s.1 9.1 7.7 3.7 3.1 2.3 3 n m l.1 27 4 8s 1z.1 m4.6 g.1 3g.7 5d.6 7.2 3.1 bo x cr nff 3d.3 c.1 p.1 20.4 5.1 l.3 2.1 4.7 e.1 3.2 p2 fqm.1' },
        lora: { name: 'Lora', weight: '400 700', files: ['', 'italic'], letters: 'd j.2m y.c 2.3t 2.1y g 3 e.1 e.1 7 m.1 5.1 g.5 5.1 f.1 p.3 3.1 o y 1l 15.1 a.1 2 f.5 z.4 2.6 6 9 8 3.2 d.1 2l.1 c 9 j 4 1s.2n 3.1 7.3 5.3 l.39 h.3 7.3 7.5 5.1 4lu 4 e3.5 p 2.2h 7r 3.1 4.2 2.2 2.2 4 a 2.1 6.1 a e y 1k 2 6 4 2 3 2e 3 c 4 4.1 3 5w 4 9 2.1 3 4.1 4 d t o 4.1 o5 f2.1 13is 26c.1' },
        oswald: { name: 'Oswald', weight: '200 700', files: [''], letters: 'd j.2m y.c 2.5t g 3 e.1 e.1 7 d.a 5.1 g.7 3.1 2.4 5.x 3.1 b.3 3.3 4 y 1l 15.1 a.1 2 f.5 z.4 2.6 3 2.1 9 8.1 2.2 6 3 4 2z w 1s.2n 3.1 7.1 7.3 l.39 h.3 9.1 7.5 5.1 4wj.1 7.1 j.1 x.1 l.1 9.1 9.1 l.5 p 2.2h 7r 3.1 4.2 2.2 2.2 4 a 2.1 6.1 a e y 19 2.1 2.1 2 2.3 3.1 2.1 3.2 2.1 2e 3 c 8.1 3 5w 3 a 2.1 3 4.1 4 d t o 4.1 o5 f2.1 15p4.1' },
        bebasneue: { name: 'Bebas Neue', weight: '400', files: [''], letters: 'd j.2m y.66 k 2y.3 p.3 s 3p a.1 2 f.5 z.4 2.2 2.2 6 k.2 d.3 2k l j 4 56q.1 7.1 j.1 x.1 l.1 9.1 9.1 l.5 p 2c.1 7j.1 4.1 3 7.2 4.2 2.2 2.2 4 a 9.1 a 18 4.5 7.9 z d 6 2c 3.1 9 2 4 8 11.1 7.3 4k 3.1 9 2.1 3 4.1 4 d t o 4.1 o5.1 10z8 2ym 3 1rz' },
        anton: { name: 'Anton', weight: '400', files: [''], letters: 'd j.2m y.69 5.4 4.6 2.b 3.1 4 3.d 7.1h 3.z 3.2 2.1 3.d 4 3.4 3.e 2 2.1 2.1 2 2 5 3 2.1 2.4 3 3 3 8.1 5 5.4 6 2.1 3 5 j 7 2.3 2.2 6.6 b.6 h i.4 2.7 2.4 8 8.6 4.5 2.1 z 1o f 6 n 531 1q 9.3 3 1i.45 2 7 2.2h 7i.4 5 2.3 3.2 2.2 2.2 4 a 2.1 6.1 a e u 4.5 7.9 o 2.1 2.1 2 2.2 4.1 3 4.1 2.1 2e 3 c 4 8 11.1 7.3 1e.3 33 3.1 9 2.1 3 4.1 4 d t o 4.1 mz.1 h.1 3.1 5.1 3.1 5.1 3 f2.1 vr.6 7 5.1 o8j.1 p.1 20.4 r.2 3.1 4.7 pm fqm.1' },
        caveat: { name: 'Caveat', weight: '400 700', files: [''], letters: 'd j.2m y.66 h 3 1e.8 8 h 2 2.2 4 2.4 5.x 4 o y 1l 16 a.1 2 f.5 z.4 2.2 2.2 3 2 i 3.2 d 3r 1w.2n 3.1 7.1 7.3 l.r 3.2f h.3 7.3 7.5 5.1 4wt.1 n.1 v.1 l.1 7.1 9.1 j.5 d.1 11.1 3.1 d.3 n.1 d.1 5.1 7r 3.1 4.2 2.2 2.2 4 a 2.1 6.1 a e u 4.5 7.9 o 2.1 2 3 3 2 6 4.2 3 2h a 2 1d.1 7.3 50 3 4 1b o 4.1 137.1 14uy u5.4' },
        dancingscript: { name: 'Dancing Script', weight: '400 700', files: [''], letters: 'd j.2m y.66 h 3 e.1 e.1 k.8 q.1 3.1 f.x f.3 3.3 4 y 2r a.1 2 f.5 z.4 2.6 3 2.1 9 8.1 2.2 6 3 4 5e3.5 p 2.2h 7u.1 4.2 2.2 2.2 4 a 9.1 a 1c 19 2.1 2.1 2 2.2 4.1 3 4.1 2.1 2h c 6b d 3 4 1b o 4.1 16sc.1' },
        pacifico: { name: 'Pacifico', weight: '400', files: [''], letters: 'd j.2m y.41 3.22 h 3 e.1 e.1 k.8 q.1 3.1 f.x f.3 3.3 4 y 2r a.1 2 f.5 z.4 2.6 3 2.1 9 8.1 2.2 6 3 2r l j 4 1s.2n 3.1 7.1 7.3 l.r 3.2f h.3 7.3 7.5 5.1 501.5 p 2.2h 7u.1 4.2 2.2 2.2 4 a 9.1 a 1c 19 2.1 2.1 2 2.3 3.1 2.1 3.2 2.1 2h c 68 d 2.1 3 4.1 4 d t o 4.1 o5 1647.1' },
        notosansbengali: { name: 'Noto Sans Bengali', weight: '100 900', files: [''], letters: 'd j.2m y.3 2 2.4 3.2 4 2.2 2.1 4.20 3.9 3.5 3.5 3.1 3.1 3.3 5.1 2.5 3.7 8.5 3.3 3.3 3.1 5.1 3.g 4a.3 s 3p a.1 2 f.5 z.4 2.2 2.2 q.2 1e.1 16e.1 i.1 r.3 2.7 3.1 3.l 2.6 2 4.3 3.8 3.1 3.3 9 5.1 2.4 3.o 3pu 2 3.1 2 9 9 3 5 3.2 ax.5 p 2c.1 7s.2 3 3.1 4.2 2.2 4 4 j.1 36 d 2x 6o qi pwl' },
        notosansdevanagari: { name: 'Noto Sans Devanagari', weight: '100 900', files: [''], letters: 'd j.2m y.3 2 2.4 2.3 4 2.2 2.1 4.20 3.9 3.5 3.5 3.1 3.1 3.3 5.1 2.5 3.7 8.5 3.3 3.3 3.1 5.1 3.g 4a.3 s 3p a.1 2 f.5 z.4 2.2 2.2 q.2 15k.3j 3td.12 2.1 av.5 p 2c.1 7s.2 3 3.1 4.2 2.2 4 4 j.1 36 d 1j 1e 6o qi pr8.9 4n.v mip.9' },
    };
    /** For letters that the chosen font does not have, in this order. */
    const OTHERS = ['hankengrotesk', 'notosansbengali', 'notosansdevanagari'];

    const known = new Map();
    /** All letters of a font, as a Set of code points. */
    function lettersOf(key) {
        if (known.has(key)) return known.get(key);
        const letters = new Set();
        let at = 0;
        for (const range of FONTS[key].letters.split(' ')) {
            const [gap, more = '0'] = range.split('.');
            at += parseInt(gap, 36);
            for (const last = at + parseInt(more, 36); ; at++) {
                letters.add(at);
                if (at === last) break;
            }
        }
        known.set(key, letters);
        return letters;
    }

    return { FONTS, OTHERS, lettersOf };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeFonts;
