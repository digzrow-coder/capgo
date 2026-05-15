import type { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { describe, expect, it, vi } from 'vitest'
import { runApply } from '../scripts/cleanup_inactive_manifest.ts'

function createClientState() {
  const manifestRows = new Map([
    ['orgs/org-1/apps/app/manifest/a.js', [{ app_version_id: '10', id: '1', s3_path: 'orgs/org-1/apps/app/manifest/a.js' }]],
    ['orgs/org-1/apps/app/manifest/b.js', [{ app_version_id: '11', id: '2', s3_path: 'orgs/org-1/apps/app/manifest/b.js' }]],
  ])
  const deletedPathBatches: string[][] = []

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK')
      return { rows: [] }

    if (sql.includes('GROUP BY m.s3_path')) {
      const limit = Number(params[0])
      return {
        rows: Array.from(manifestRows.entries()).slice(0, limit).map(([s3_path, rows]) => ({
          first_manifest_id: rows[0].id,
          manifest_rows: String(rows.length),
          s3_path,
          versions: String(new Set(rows.map(row => row.app_version_id)).size),
        })),
      }
    }

    if (sql.includes('SELECT DISTINCT m.s3_path'))
      return { rows: [] }

    if (sql.includes('DELETE FROM public.manifest')) {
      const paths = params[0] as string[]
      deletedPathBatches.push([...paths])
      const deletedRows = paths.flatMap(path => manifestRows.get(path) ?? [])
      for (const path of paths)
        manifestRows.delete(path)
      return { rows: deletedRows }
    }

    if (sql.includes('SELECT DISTINCT app_id'))
      return { rows: [{ app_id: 'app' }] }

    return { rows: [] }
  })

  return {
    client: { query } as any,
    deletedPathBatches,
    manifestRows,
  }
}

function getDeleteKey(command: DeleteObjectCommand) {
  return (command as unknown as { input: { Key: string } }).input.Key
}

describe('cleanup inactive manifest admin script', () => {
  it('keeps failed R2 deletions retryable before deleting manifest rows', async () => {
    const state = createClientState()
    const failedOnce = new Set(['orgs/org-1/apps/app/manifest/b.js'])
    const s3 = {
      send: vi.fn(async (command: DeleteObjectCommand) => {
        const key = getDeleteKey(command)
        if (failedOnce.delete(key))
          throw new Error('temporary R2 failure')
      }),
    }

    const firstRun = await runApply(state.client, s3 as any, 'capgo', 10, 1, 0, 2)

    expect(firstRun).toEqual({ totalDbRows: 1, totalR2Deleted: 1, totalR2Failed: 1 })
    expect(state.deletedPathBatches).toEqual([['orgs/org-1/apps/app/manifest/a.js']])
    expect(state.manifestRows.has('orgs/org-1/apps/app/manifest/b.js')).toBe(true)

    const secondRun = await runApply(state.client, s3 as any, 'capgo', 10, 1, 0, 2)

    expect(secondRun).toEqual({ totalDbRows: 1, totalR2Deleted: 1, totalR2Failed: 0 })
    expect(state.deletedPathBatches).toEqual([
      ['orgs/org-1/apps/app/manifest/a.js'],
      ['orgs/org-1/apps/app/manifest/b.js'],
    ])
    expect(state.manifestRows.size).toBe(0)
  })
})
