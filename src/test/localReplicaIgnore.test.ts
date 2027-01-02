import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import Module = require('node:module');

// Load the real provider without an extension host. Record filesystem calls
// so a skipped upload that still reads a large file fails the test.
function replica(patterns?: string[]) {
    const calls: string[] = [];
    const fs = {
        async readDirectory(uri: string) {
            calls.push('list ' + uri);
            return uri === '/' ? [['build', 2], ['cache-1', 2], ['draft.tmp.123', 1]] : [];
        },
        async stat(uri: string) {
            calls.push('stat ' + uri);
            return { type: uri === '/build' ? 2 : 1 };
        },
        async readFile(uri: string) { calls.push('read ' + uri); return new Uint8Array([1]); },
        async writeFile(uri: string) { calls.push('write ' + uri); },
        async createDirectory(uri: string) { calls.push('mkdir ' + uri); },
        async delete(uri: string) { calls.push('delete ' + uri); },
    };
    /* eslint-disable @typescript-eslint/naming-convention -- match the VS Code API and settings key */
    const vscode = {
        workspace: { fs },
        window: { withProgress: (_: unknown, run: Function) => run({ report() {} }, {}) },
        l10n: { t: (s: string) => s },
        ThemeIcon: class {},
        ProgressLocation: { Notification: 1 },
        FileType: { File: 1, Directory: 2 },
        Uri: { joinPath: (_: unknown, name: string) => name },
    };
    const vfs = {
        pathToUri: (name: string) => name,
        getProjectSCMPersist: () => ({ settings: { 'ignore-patterns': patterns } }),
    };
    /* eslint-enable @typescript-eslint/naming-convention */
    const provider = require.resolve('../scm/localReplicaSCM');
    const cached = require.cache[provider];
    const loader = Module as any;
    const load = loader._load;
    try {
        delete require.cache[provider];
        loader._load = function (id: string, ...args: unknown[]) {
            if (id === 'vscode') { return vscode; }
            if (id === '../core/remoteFileSystemProvider') { return {}; }
            return load.call(this, id, ...args);
        };
        const { LocalReplicaSCMProvider: providerClass } = require(provider);
        const scm = new providerClass(vfs, '/local');
        return { scm, calls };
    } finally {
        loader._load = load;
        if (cached) { require.cache[provider] = cached; }
        else { delete require.cache[provider]; }
    }
}

test('initial sync skips root-relative files and prunes ignored subtrees', async () => {
    const { scm, calls } = replica(['build/**', '/cache-*/**', '*.tmp.*']);
    await scm.overwrite();
    assert.deepEqual(calls, ['list /']);
});

test('ignored watcher events never stat, read, write or delete a file', async () => {
    const { scm, calls } = replica(['build/**', '/cache-*/**', '**/*.tmp.*']);
    for (const direction of ['push', 'pull']) {
        for (const path of ['/build/plot.pdf', '/cache-1/data.bin', '/tex/x.tmp.123']) {
            await scm.applySync(direction, 'update', path, path, '/target');
            await scm.applySync(direction, 'delete', path, path, '/target');
        }
    }
    assert.deepEqual(calls, []);
});

test('the ignored directory itself is neither created nor recursively deleted', async () => {
    const { scm, calls } = replica(['build/**']);
    await scm.applySync('push', 'update', '/build', '/build', '/target');
    await scm.applySync('push', 'delete', '/build', '/build', '/target');
    assert.deepEqual(calls, ['stat /build']);
});

test('ignoring a temporary file still allows the final file to sync', async () => {
    const { scm, calls } = replica(['**/*.tmp.*']);
    await scm.applySync('push', 'update', '/src/a.tex.tmp.123', '/temp', '/target');
    await scm.applySync('push', 'update', '/src/a.tex', '/final', '/target');
    assert.deepEqual(calls, ['stat /final', 'read /final', 'write /target', 'read /target']);
});

test('root patterns leave nested and similarly named paths alone', () => {
    const { scm } = replica(['build/**', '/cache/**', '*.tmp.*']);
    for (const name of ['/src/build/a.tex', '/src/cache/a.tex', '/builder/a.tex', '/src/a.tmp.1']) {
        assert.equal(scm.matchIgnorePatterns(name), false, name);
    }
});

test('default hidden and LaTeX patterns still match before file access', async () => {
    const { scm, calls } = replica();
    for (const path of ['/.overleaf/settings.json', '/tex/.cache/x', '/main.aux', '/tex/main.log']) {
        await scm.applySync('push', 'update', path, path, '/target');
    }
    assert.deepEqual(calls, []);
    assert.equal(scm.matchIgnorePatterns('/main.tex'), false);
});
