import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { actionCommand, classifyDockerError, inspectCommand, listCommand, logsCommand, parseContainers, shellCommand } from '../../src/ssh/docker'

const ID1 = 'a6621f6c7c7ef3b7e196b497ae9cc416876c3da6baa4a7a6af12403342cd4694'
const ID2 = 'b'.repeat(64)
const ID3 = 'c'.repeat(64)

describe('docker containers', () => {
    it('reads docker ps JSON lines (Docker 29), running first', () => {
        const out = [
            // real output of `docker ps -a --no-trunc --format '{{json .}}'` (Docker Desktop 29.x)
            `{"Command":"\\"sh -c 'sleep 30'\\"","CreatedAt":"2026-11-15 21:23:21 +0900 KST","HealthStatus":"none","ID":"${ID1}","Image":"alpine:3.20","Labels":"desktop.docker.io/ports.scheme=v2","LocalVolumes":"0","Mounts":"","Names":"zeta","Networks":"bridge","Platform":{"architecture":"amd64","os":"linux"},"Ports":"","RunningFor":"1 second ago","Size":"4.1kB (virtual 8.5MB)","State":"running","Status":"Up Less than a second"}`,
            `{"ID":"${ID2}","Image":"postgres:16","Names":"db,legacy-alias","Ports":"0.0.0.0:5432->5432/tcp","State":"exited","Status":"Exited (0) 2 days ago"}`,
            `{"ID":"${ID3}","Image":"nginx","Names":"alpha","Ports":"80/tcp","State":"running","Status":"Up 3 hours"}`,
            'WARNING: something on stdout',
            '{"ID":"not-an-id","Names":"evil; rm -rf /"}',
            '{broken json',
        ].join('\n')
        assert.deepEqual(parseContainers(out).map(c => [c.name, c.state]), [['alpha', 'running'], ['zeta', 'running'], ['db', 'exited']])
        assert.deepEqual(parseContainers(out)[2], { id: ID2, name: 'db', image: 'postgres:16', state: 'exited', status: 'Exited (0) 2 days ago', ports: '0.0.0.0:5432->5432/tcp' })
    })

    it('older Docker without State: from the status text', () => {
        const line = (id: string, status: string) => `{"ID":"${id}","Image":"x","Names":"n${id[0]}","Status":"${status}"}`
        const list = parseContainers([line(ID1, 'Up 2 minutes (Paused)'), line(ID2, 'Restarting (1) 5 seconds ago'), line(ID3, 'Up 1 hour')].join('\n'))
        assert.deepEqual(list.map(c => c.state), ['running', 'paused', 'restarting'])
    })

    it('tells why docker ps failed', () => {
        assert.equal(classifyDockerError(127, 'sh: docker: not found'), 'missing')
        assert.equal(classifyDockerError(1, 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock'), 'permission')
        assert.equal(classifyDockerError(1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'), 'daemon')
        assert.equal(classifyDockerError(1, 'sudo: a password is required'), 'other')
    })

    it('builds commands with the container id only', () => {
        assert.equal(listCommand('docker'), "docker ps -a --no-trunc --format '{{json .}}'")
        assert.equal(logsCommand('sudo -n docker', ID1, 50), `sudo -n docker logs -f --tail 50 ${ID1} 2>&1`)
        assert.equal(actionCommand('docker', 'restart', ID1), `docker restart ${ID1}`)
        assert.equal(inspectCommand('docker', ID1), `docker inspect ${ID1}`)
        assert.match(shellCommand('sudo -n docker', ID1), new RegExp(`^sudo docker exec -it ${ID1} sh -c 'if command -v bash`))
        assert.throws(() => actionCommand('docker', 'stop', 'web; rm -rf /'), /not a container id/)
    })
})
