/**
 * electron-builder afterPack hook
 * 
 * Stamps the packaged VideoForge.exe with correct Windows PE metadata
 * (icon, FileDescription, ProductName, CompanyName, etc.) using rcedit.
 * 
 * This is necessary because signAndEditExecutable must be set to false
 * (the winCodeSign package extraction fails due to symlink permission
 * issues on Windows), which means electron-builder skips its built-in
 * rcedit step. We do it manually here instead.
 */
const path = require('path');
const { rcedit } = require('rcedit');
const { EXE_NAME, FFMPEG, isFilled, missingModels } = require('./ai-tools');

/** Stop the build if a bundled program, model or license is missing. */
function checkTools(context) {
    const dir = context.packager.getResourcesDir(context.appOutDir);
    const files = [
        ...['realesr-general-x4v3.param', 'realesr-general-x4v3.bin', 'THIRD-PARTY-LICENSES.txt'].map(name => `models/${name}`),
        ...(context.electronPlatformName === 'win32' ? [...Object.keys(FFMPEG.files), 'ffmpeg-SOURCE.txt', EXE_NAME, 'vcomp140.dll'].map(name => `tools/${name}`) : []),
        ...['electron-LICENSE.txt', 'packages-LICENSES.txt'].map(name => `licenses/${name}`),
    ];
    const missing = [...files.filter(name => !isFilled(path.join(dir, name))), ...missingModels(path.join(dir, 'tools'))];
    if (missing.length) throw new Error(`The packaged app has no ${missing.join(', ')}. Run "node setup-tools.js" first.`);
}

module.exports = async function afterPack(context) {
    checkTools(context);

    // Only edit the exe on Windows builds
    if (context.electronPlatformName !== 'win32') {
        return;
    }

    const exePath = path.join(
        context.appOutDir,
        `${context.packager.appInfo.productFilename}.exe`
    );

    const iconPath = path.join(context.packager.projectDir, 'build', 'icon.ico');

    console.log(`  • branding executable with rcedit  path=${exePath}`);

    await rcedit(exePath, {
        icon: iconPath,
        'version-string': {
            FileDescription: 'VideoForge',
            ProductName: 'VideoForge',
            CompanyName: 'VideoForge',
            InternalName: 'VideoForge',
            OriginalFilename: 'VideoForge.exe',
            LegalCopyright: 'Copyright (c) 2026 Soubhik Sadhu',
        },
        'file-version': context.packager.appInfo.version,
        'product-version': context.packager.appInfo.version,
    });

    console.log('  • executable branding complete');
};
