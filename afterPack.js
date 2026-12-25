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
const { isFilled } = require('./ai-tools');

/** Stop the build if the bundled AI model or its license is missing. */
function checkModel(context) {
    const dir = path.join(context.packager.getResourcesDir(context.appOutDir), 'models');
    for (const name of ['realesr-general-x4v3.param', 'realesr-general-x4v3.bin', 'THIRD-PARTY-LICENSES.txt']) {
        if (!isFilled(path.join(dir, name))) throw new Error(`The packaged app has no models/${name}`);
    }
}

module.exports = async function afterPack(context) {
    checkModel(context);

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
            LegalCopyright: 'Copyright © 2024-2026 VideoForge. All rights reserved.',
        },
        'file-version': context.packager.appInfo.version,
        'product-version': context.packager.appInfo.version,
    });

    console.log('  • executable branding complete');
};
