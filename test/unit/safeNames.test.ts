import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { isListableName, localPathInside } from '../../src/sftp/safeNames'

describe('remote names that would be local paths (SEC-18)', () => {
    it('leaves out names a POSIX server cannot have, and backslash names on Windows', () => {
        for (const name of ['', '.', '..', 'a/b', '../x', 'a\0b']) {
            assert.equal(isListableName(name, 'linux'), false, JSON.stringify(name))
            assert.equal(isListableName(name, 'win32'), false, JSON.stringify(name))
        }
        // A valid Linux file name; on Windows it is a path that leaves the download folder
        const evil = '..\\..\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.bat'
        assert.equal(isListableName(evil, 'win32'), false)
        assert.equal(isListableName(evil, 'linux'), true)
        for (const name of ['file.txt', '.bashrc', '...', 'with space', 'é', 'a:b']) {
            assert.equal(isListableName(name, 'win32'), true, name)
        }
    })

    it('keeps a synced file inside the linked folder', () => {
        assert.equal(localPathInside('C:\\work\\site', 'css/a.css', 'win32'), 'C:\\work\\site\\css\\a.css')
        assert.equal(localPathInside('/home/me/site', 'css/a.css', 'linux'), '/home/me/site/css/a.css')
        assert.equal(localPathInside('C:\\work\\site', '..\\..\\x.bat', 'win32'), undefined)
        assert.equal(localPathInside('C:\\work\\site', 'sub/..\\..\\..\\x.bat', 'win32'), undefined)
        assert.equal(localPathInside('/home/me/site', '../../.bashrc', 'linux'), undefined)
        assert.equal(localPathInside('/home/me/site', 'a//b', 'linux'), undefined)
        assert.equal(localPathInside('/home/me/site', '', 'linux'), undefined)
    })
})
