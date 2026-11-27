import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { FileInfo, FileType } from 'basic-ftp'
import { defaultPort, describeProfile, isFtpHost, normalizeProfile } from '../../src/config/profile'
import { formToPatch, hostToForm } from '../../src/config/hostForm'
import { readPinFile, writePinFile } from '../../src/ftp/ftpPinFile'
import { ftpErrorCode, ftpPath, parseListDate, toRemoteStat } from '../../src/ftp/ftpSession'
import { certificateKey, certificatePin, checkCertificate, normalizeFingerprint, replacePlan, sameFingerprint } from '../../src/ftp/ftpTrust'
import { SFTP_STATUS } from '../../src/sftp/sftpOps'

describe('FTP hosts: the host model (CONN-35)', () => {
    it('protocol and its default port', () => {
        const ftps = normalizeProfile({ id: 'f', host: 'files.example.com', protocol: 'ftps', user: 'web' }, 'settings').profile!
        assert.equal(ftps.protocol, 'ftps')
        assert.equal(ftps.port, 21)
        assert.ok(isFtpHost(ftps))
        assert.equal(ftps.name, 'web@files.example.com')
        assert.equal(describeProfile(ftps), 'ftps://web@files.example.com')
        const implicit = normalizeProfile({ id: 'i', host: 'h', protocol: 'ftps-implicit' }, 'settings').profile!
        assert.equal(implicit.port, 990)
        assert.equal(describeProfile({ ...implicit, port: 2121 }), 'ftps://h:2121')
        assert.equal(describeProfile(normalizeProfile({ id: 'p', host: 'h', protocol: 'ftp', port: 21 }, 'settings').profile!), 'ftp://h')
        const ssh = normalizeProfile({ id: 's', host: 'h' }, 'settings').profile!
        assert.equal(ssh.protocol, undefined)
        assert.equal(ssh.port, 22)
        assert.ok(!isFtpHost(ssh))
        assert.ok(!isFtpHost({ protocol: 'ssh' }))
        assert.deepEqual([defaultPort('ssh'), defaultPort('ftp'), defaultPort('ftps'), defaultPort('ftps-implicit')], [22, 21, 21, 990])
        assert.match(normalizeProfile({ id: 'x', host: 'h', protocol: 'sftp' }, 'settings').errors.join(), /protocol/)
    })

    it('the host editor keeps the protocol and leaves the default port out', () => {
        const form = hostToForm({ id: 'f', host: 'h', protocol: 'ftps', port: 21 })
        assert.equal(form.protocol, 'ftps')
        const { patch, errors } = formToPatch(form, { id: 'f' })
        assert.deepEqual(errors, [])
        assert.equal(patch.protocol, 'ftps')
        assert.equal(patch.port, undefined, '21 is the default for FTPS')
        assert.equal(formToPatch({ ...form, protocol: 'ftps-implicit', port: '21' }, { id: 'f' }).patch.port, 21)
        assert.equal(formToPatch({ ...form, protocol: 'ssh', port: '' }, { id: 'f' }).patch.protocol, undefined, 'ssh is not written')
        assert.equal(hostToForm({ id: 's', host: 'h' }).protocol, 'ssh')
        assert.ok(formToPatch({ ...form, protocol: 'gopher' }, { id: 'f' }).errors.some(e => e.field === 'protocol'))
    })
})

describe('FTP hosts: listings and errors (CONN-35)', () => {
    it('reads LIST dates', () => {
        const now = new Date(Date.UTC(2026, 10, 18, 12, 0))
        assert.equal(parseListDate('Nov 18 10:05', now), Date.UTC(2026, 10, 18, 10, 5))
        assert.equal(parseListDate('Dec 24 10:05', now), Date.UTC(2025, 11, 24, 10, 5), 'a date ahead is last year')
        assert.equal(parseListDate('Mar  3  2024', now), Date.UTC(2024, 2, 3))
        assert.equal(parseListDate('11-18-26  09:30PM', now), Date.UTC(2026, 10, 18, 21, 30))
        assert.equal(parseListDate('11-18-26  12:10AM', now), Date.UTC(2026, 10, 18, 0, 10))
        assert.equal(parseListDate('11-18-2026  13:45', now), Date.UTC(2026, 10, 18, 13, 45))
        assert.equal(parseListDate('yesterday', now), 0)
    })

    it('turns listing entries into stats', () => {
        const f = new FileInfo('a.txt')
        f.type = FileType.File
        f.size = 42
        f.permissions = { user: 6, group: 4, world: 4 }
        f.rawModifiedAt = 'Nov 18 10:05'
        const st = toRemoteStat(f, new Date(Date.UTC(2026, 10, 18, 12)))
        assert.deepEqual(st, { kind: 'file', size: 42, mtimeMs: Date.UTC(2026, 10, 18, 10, 5), permissions: 0o644 })
        const d = new FileInfo('dir')
        d.type = FileType.Directory
        d.modifiedAt = new Date(5000)
        assert.deepEqual(toRemoteStat(d), { kind: 'directory', size: 0, mtimeMs: 5000, permissions: 0o755 }, 'no UNIX permissions (Windows servers, MLSD)')
        const l = new FileInfo('link')
        l.type = FileType.SymbolicLink
        assert.equal(toRemoteStat(l).kind, 'symlink')
    })

    it('maps FTP replies to the file system errors', () => {
        assert.equal(ftpErrorCode(550, 'No such file or directory'), SFTP_STATUS.NO_SUCH_FILE)
        assert.equal(ftpErrorCode(550, 'Requested action not taken'), SFTP_STATUS.NO_SUCH_FILE)
        assert.equal(ftpErrorCode(451, 'ENOENT: no such file or directory'), SFTP_STATUS.NO_SUCH_FILE)
        assert.equal(ftpErrorCode(550, 'Permission denied'), SFTP_STATUS.PERMISSION_DENIED)
        assert.equal(ftpErrorCode(553, 'File name not allowed'), SFTP_STATUS.PERMISSION_DENIED)
        assert.equal(ftpErrorCode(550, 'File exists'), SFTP_STATUS.FILE_ALREADY_EXISTS)
        assert.equal(ftpErrorCode(421, 'Timeout'), SFTP_STATUS.CONNECTION_LOST)
        assert.equal(ftpErrorCode(502, 'Command not implemented'), SFTP_STATUS.OP_UNSUPPORTED)
        assert.equal(ftpErrorCode(451, 'Local error'), SFTP_STATUS.FAILURE)
        assert.equal(ftpErrorCode(undefined, 'x'), SFTP_STATUS.FAILURE)
    })

    it('server paths never become local paths', () => {
        assert.equal(ftpPath('/home/web', '.'), '/home/web')
        assert.equal(ftpPath('/home/web', 'site/index.html'), '/home/web/site/index.html')
        assert.equal(ftpPath('/home/web', '/etc/../var/www/'), '/var/www')
        assert.equal(ftpPath('\\', '.'), '/', 'Windows servers answer PWD with a backslash')
        assert.equal(ftpPath('\\sites\\a', 'b'), '/sites/a/b')
        assert.equal(ftpPath('', ''), '/')
    })
})

describe('FTP hosts: trusted FTPS certificates (SEC-29)', () => {
    const A = 'AB:'.repeat(31) + 'AB'
    const B = 'CD:'.repeat(31) + 'CD'

    it('fingerprints compare with or without separators and in any case', () => {
        assert.equal(normalizeFingerprint(A.replace(/:/g, '').toLowerCase()), A)
        assert.equal(normalizeFingerprint(A.replace(/:/g, ' ')), A)
        assert.equal(normalizeFingerprint('AB:CD'), undefined)
        assert.equal(normalizeFingerprint(42), undefined)
        assert.ok(sameFingerprint(A, A.toLowerCase()))
        assert.ok(!sameFingerprint(A, B))
        assert.ok(!sameFingerprint('', ''), 'no fingerprint matches nothing')
        assert.equal(certificateKey('ftp.example.com', 21), 'ftp.example.com:21')
    })

    it('the user setting wins over a fingerprint trusted in a dialog', () => {
        const key = 'h:21'
        assert.deepEqual(certificatePin(key, { [key]: A }, { [key]: B }), { source: 'settings', fingerprint: A })
        assert.deepEqual(certificatePin(key, {}, { [key]: B }), { source: 'saved', fingerprint: B })
        assert.deepEqual(certificatePin(key, { 'other:21': A }, undefined), undefined)
        assert.deepEqual(certificatePin(key, { [key]: '  ' }, { [key]: B }), { source: 'saved', fingerprint: B }, 'an empty setting pins nothing')
        assert.deepEqual(certificatePin(key, { [key]: 'not hex' }, {}), { source: 'settings', fingerprint: 'not hex' }, 'a malformed setting still pins (and matches nothing)')
    })

    it('a certificate other than the pinned one is refused, not asked about', () => {
        assert.equal(checkCertificate(A, undefined), 'unknown')
        assert.equal(checkCertificate(A, { source: 'saved', fingerprint: A }), 'pinned')
        assert.equal(checkCertificate(A, { source: 'settings', fingerprint: A.replace(/:/g, '').toLowerCase() }), 'pinned')
        assert.equal(checkCertificate(B, { source: 'saved', fingerprint: A }), 'changed')
        assert.equal(checkCertificate(B, { source: 'settings', fingerprint: A }), 'changed')
        assert.equal(checkCertificate('', { source: 'saved', fingerprint: A }), 'changed', 'no certificate at all')
        assert.equal(checkCertificate(A, { source: 'settings', fingerprint: 'not hex' }), 'changed')
    })

    it('replacing: only a saved pin is replaced, a setting is changed by the user', () => {
        const untrusted = (fingerprint: string): { fingerprint: string, trusted: boolean } => ({ fingerprint, trusted: false })
        assert.equal(replacePlan(untrusted(B), { source: 'saved', fingerprint: A }), 'replace')
        assert.equal(replacePlan(untrusted(B), { source: 'settings', fingerprint: A }), 'settings')
        assert.equal(replacePlan(untrusted(A), { source: 'saved', fingerprint: A }), 'same')
        assert.equal(replacePlan(untrusted(A), { source: 'settings', fingerprint: A }), 'same')
        assert.equal(replacePlan(untrusted(A), undefined), 'none')
        assert.equal(replacePlan({ fingerprint: B, trusted: true }, { source: 'saved', fingerprint: A }), 'system', 'the system trusts it: no pin is checked')
        assert.equal(replacePlan({ fingerprint: B, trusted: true }, undefined), 'system')
    })
})

describe('FTP hosts: the file of trusted FTPS certificates (SEC-29)', () => {
    const A = 'AA:'.repeat(31) + 'AA'
    const B = 'BB:'.repeat(31) + 'BB'

    it('no file yet: undefined; written pins read back right away, the folder is created', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-pins-'))
        try {
            const file = path.join(dir, 'globalStorage', 'pins.json')
            assert.equal(await readPinFile(file), undefined)
            await writePinFile(file, { 'h:21': A })
            assert.deepEqual(await readPinFile(file), { 'h:21': A })
            await writePinFile(file, { 'h:21': B, 'g:990': A })
            assert.deepEqual(await readPinFile(file), { 'h:21': B, 'g:990': A }, 'the latest write, at once')
            await writePinFile(file, {})
            assert.deepEqual(await readPinFile(file), {}, 'an empty file is not "no file"')
            assert.deepEqual(fs.readdirSync(path.dirname(file)), ['pins.json'], 'no temporary file left')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('a damaged file is an error, not "nothing pinned"; entries that are not fingerprints are skipped', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dari-pins-'))
        try {
            const file = path.join(dir, 'pins.json')
            fs.writeFileSync(file, '{"h:21": "AA')
            await assert.rejects(readPinFile(file))
            fs.writeFileSync(file, '["h:21"]')
            await assert.rejects(readPinFile(file), /not a JSON object/)
            fs.writeFileSync(file, JSON.stringify({ 'h:21': A, 'n:21': 5, 'e:21': '' }))
            assert.deepEqual(await readPinFile(file), { 'h:21': A })
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
