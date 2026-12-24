// Runs before the server: point Chrome and Xvfb at the copies in /home/container
// (or wherever they were unpacked), and apply small-host defaults.
//
// The Pterodactyl panel (VisiHost) only lets you edit the startup command and
// the egg variables; it has no per-app environment form. This module finds the
// binaries/libs we uploaded and sets the same env vars `loadConfig()` reads, so
// the server works there without a wrapper script. On a normal host (Docker,
// Railway, a VPS) it is a no-op when the paths are absent: it only sets what it
// actually finds, and `||=` never overrides an env var that was set explicitly.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.HOME || '/home/container';
const pick = (...cands: string[]) => cands.find((p) => fs.existsSync(p));
const addPath = (dir: string | undefined) => {
    if (!dir) return;
    const cur = (process.env.PATH || '').split(':');
    if (!cur.includes(dir)) process.env.PATH = `${dir}:${process.env.PATH || ''}`;
};

// Chrome binary
if (!process.env.CHROME_PATH) {
    const chrome = pick(
        path.join(ROOT, 'chrome/chrome-linux64/chrome'),
        path.join(ROOT, 'chrome-linux64/chrome'),
        '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    );
    if (chrome) process.env.CHROME_PATH = chrome;
}

// Xvfb binary (the xvfb npm package spawns "Xvfb" from PATH)
const xvfb = pick(path.join(ROOT, 'xvfb/bin/Xvfb'), path.join(ROOT, 'bin/Xvfb'));
addPath(xvfb ? path.dirname(xvfb) : path.join(ROOT, 'xvfb/bin'));

// Rootless system libs for Chrome (only if you had to upload libs/)
if (fs.existsSync(path.join(ROOT, 'libs'))) {
    const dirs: string[] = [];
    const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.so') || e.name.includes('.so.')) dirs.push(path.dirname(p));
        }
    };
    walk(path.join(ROOT, 'libs'));
    const uniq = [...new Set(dirs)].join(':');
    process.env.LD_LIBRARY_PATH = `${uniq}:${process.env.LD_LIBRARY_PATH || ''}`;
    process.env.DISPLAY = process.env.DISPLAY || ':99';
}

// 1 GB plan defaults (the panel has no env vars for these). `||=` keeps any
// explicit value; these only fill in when the variable is unset/empty.
process.env.BROWSER_LIMIT ||= '1';
process.env.MAX_QUEUE ||= '4';
process.env.MAX_RSS_MB ||= '400';
process.env.PAGE_POOL_SIZE ||= '0';
process.env.TIMEOUT ||= '25000';
// The allocation port arrives as SERVER_PORT on Pterodactyl; config reads both
// PORT and SERVER_PORT, so nothing to copy here.

console.log('[bootstrap] CHROME_PATH=' + (process.env.CHROME_PATH || '(not found)'));
console.log('[bootstrap] PATH has Xvfb: ' + (process.env.PATH || '').split(':').some((d) => fs.existsSync(path.join(d, 'Xvfb'))));
