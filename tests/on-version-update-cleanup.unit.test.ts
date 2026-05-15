import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  appVersionsMetaSelectEq,
  appVersionsMetaUpdate,
  appVersionsMetaUpdateEq,
  closeClient,
  createStatsMeta,
  deleteObject,
  getDrizzleClient,
  getPgClient,
  manifestEntries,
  pgQuery,
  supabaseAdmin,
} = vi.hoisted(() => {
  const appVersionsMetaSelectEq = vi.fn()
  const appVersionsMetaSelect = vi.fn(() => ({ eq: appVersionsMetaSelectEq }))
  const appVersionsMetaUpdateEq = vi.fn()
  const appVersionsMetaUpdate = vi.fn(() => ({ eq: appVersionsMetaUpdateEq }))
  const manifestEntries: any[] = []
  const supabaseFrom = vi.fn((table: string) => {
    if (table === 'app_versions_meta') {
      return {
        select: appVersionsMetaSelect,
        update: appVersionsMetaUpdate,
      }
    }
    return {}
  })
  const pgQuery = vi.fn()

  return {
    appVersionsMetaSelectEq,
    appVersionsMetaUpdate,
    appVersionsMetaUpdateEq,
    closeClient: vi.fn(),
    createStatsMeta: vi.fn(),
    deleteObject: vi.fn(),
    getDrizzleClient: vi.fn(() => ({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => manifestEntries),
        })),
      })),
    })),
    getPgClient: vi.fn(() => ({ query: pgQuery })),
    manifestEntries,
    pgQuery,
    supabaseAdmin: vi.fn(() => ({ from: supabaseFrom })),
    supabaseFrom,
  }
})

vi.mock('../supabase/functions/_backend/utils/s3.ts', () => ({
  getPath: vi.fn(),
  s3: {
    deleteObject,
  },
}))

vi.mock('../supabase/functions/_backend/utils/stats.ts', () => ({
  createStatsMeta,
}))

vi.mock('../supabase/functions/_backend/utils/supabase.ts', () => ({
  supabaseAdmin,
}))

vi.mock('../supabase/functions/_backend/utils/pg.ts', () => ({
  closeClient,
  getDrizzleClient,
  getPgClient,
}))

vi.mock('../supabase/functions/_backend/utils/logging.ts', () => ({
  cloudlog: vi.fn(),
  cloudlogErr: vi.fn(),
}))

const { deleteIt } = await import('../supabase/functions/_backend/triggers/on_version_update.ts')

function createContext() {
  return {
    get: vi.fn(() => undefined),
    json: vi.fn((body: unknown, status = 200) => new Response(JSON.stringify(body), { status })),
  } as any
}

function createVersion(overrides: Record<string, unknown> = {}) {
  return {
    app_id: 'com.cleanup.test',
    id: 123,
    manifest: null,
    name: '1.0.0',
    r2_path: 'orgs/org-1/apps/com.cleanup.test/1.0.0.zip',
    storage_provider: 'r2',
    ...overrides,
  } as any
}

describe('on_version_update deleted version cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    manifestEntries.length = 0
    deleteObject.mockResolvedValue(true)
    createStatsMeta.mockResolvedValue({ error: null })
    pgQuery.mockResolvedValue({ rows: [], rowCount: 0 })
    appVersionsMetaSelectEq.mockReturnValue({
      single: vi.fn(async () => ({ data: { size: 1234 }, error: null })),
    })
    appVersionsMetaUpdateEq.mockResolvedValue({ error: null })
  })

  it('deletes the bundle directly and clears stored size for soft-deleted versions', async () => {
    const response = await deleteIt(createContext(), createVersion())

    expect(response.status).toBe(200)
    expect(deleteObject).toHaveBeenCalledWith(expect.anything(), 'orgs/org-1/apps/com.cleanup.test/1.0.0.zip')
    expect(appVersionsMetaUpdate).toHaveBeenCalledWith({ size: 0 })
    expect(appVersionsMetaUpdateEq).toHaveBeenCalledWith('id', 123)
    expect(createStatsMeta).toHaveBeenCalledWith(expect.anything(), 'com.cleanup.test', 123, -1234)
  })

  it('still clears stale metadata when the deleted version has no bundle path', async () => {
    const response = await deleteIt(createContext(), createVersion({ r2_path: null }))

    expect(response.status).toBe(200)
    expect(deleteObject).not.toHaveBeenCalled()
    expect(appVersionsMetaUpdate).toHaveBeenCalledWith({ size: 0 })
    expect(createStatsMeta).toHaveBeenCalledWith(expect.anything(), 'com.cleanup.test', 123, -1234)
  })

  it('keeps the queue retryable when R2 deletion fails', async () => {
    deleteObject.mockResolvedValue(false)

    await expect(deleteIt(createContext(), createVersion())).rejects.toThrow('Cannot delete S3 object for deleted version')
    expect(appVersionsMetaUpdate).not.toHaveBeenCalled()
    expect(createStatsMeta).not.toHaveBeenCalled()
  })

  it('still deletes manifest rows when version metadata is missing', async () => {
    manifestEntries.push({
      id: 456,
      app_version_id: 123,
      file_name: 'www/app.js',
      file_hash: 'hash-1',
      s3_path: 'orgs/org-1/apps/com.cleanup.test/manifest/www/app.js',
    })
    appVersionsMetaSelectEq.mockReturnValue({
      single: vi.fn(async () => ({ data: null, error: { message: 'not found' } })),
    })

    const response = await deleteIt(createContext(), createVersion({ r2_path: null }))

    expect(response.status).toBe(200)
    expect(appVersionsMetaUpdate).not.toHaveBeenCalled()
    expect(createStatsMeta).not.toHaveBeenCalled()
    expect(pgQuery).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext($1))', ['manifest-cleanup:orgs/org-1/apps/com.cleanup.test/manifest/www/app.js'])
    expect(pgQuery).toHaveBeenCalledWith(expect.stringContaining('id <> $4'), ['www/app.js', 'hash-1', 'orgs/org-1/apps/com.cleanup.test/manifest/www/app.js', 456])
    expect(deleteObject).toHaveBeenCalledWith(expect.anything(), 'orgs/org-1/apps/com.cleanup.test/manifest/www/app.js')
    expect(pgQuery).toHaveBeenCalledWith('DELETE FROM manifest WHERE id = $1', [456])
    expect(pgQuery).toHaveBeenCalledWith('COMMIT')
  })

  it('still attempts manifest cleanup when bundle deletion fails', async () => {
    manifestEntries.push({
      id: 789,
      app_version_id: 123,
      file_name: 'www/index.html',
      file_hash: 'hash-2',
      s3_path: 'orgs/org-1/apps/com.cleanup.test/manifest/www/index.html',
    })
    deleteObject.mockImplementation(async (_c: unknown, path: string) => !path.endsWith('.zip'))

    await expect(deleteIt(createContext(), createVersion())).rejects.toThrow('Cannot delete S3 object for deleted version')

    expect(pgQuery).toHaveBeenCalledWith(expect.stringContaining('id <> $4'), ['www/index.html', 'hash-2', 'orgs/org-1/apps/com.cleanup.test/manifest/www/index.html', 789])
    expect(pgQuery).toHaveBeenCalledWith('DELETE FROM manifest WHERE id = $1', [789])
    expect(appVersionsMetaUpdate).not.toHaveBeenCalled()
    expect(createStatsMeta).not.toHaveBeenCalled()
  })

  it('keeps manifest rows retryable when manifest R2 deletion fails', async () => {
    manifestEntries.push({
      id: 987,
      app_version_id: 123,
      file_name: 'www/retry.js',
      file_hash: 'hash-retry',
      s3_path: 'orgs/org-1/apps/com.cleanup.test/manifest/www/retry.js',
    })
    deleteObject.mockResolvedValue(false)

    await expect(deleteIt(createContext(), createVersion({ r2_path: null }))).rejects.toThrow('Cannot delete S3 objects for deleted version manifests')

    expect(deleteObject).toHaveBeenCalledWith(expect.anything(), 'orgs/org-1/apps/com.cleanup.test/manifest/www/retry.js')
    expect(pgQuery).not.toHaveBeenCalledWith('DELETE FROM manifest WHERE id = $1', [987])
    expect(pgQuery).not.toHaveBeenCalledWith('UPDATE app_versions SET manifest_count = 0 WHERE id = $1', [123])
    expect(pgQuery).toHaveBeenCalledWith('ROLLBACK')
  })

  it('keeps shared manifest files in storage when another version still references them', async () => {
    manifestEntries.push({
      id: 654,
      app_version_id: 123,
      file_name: 'www/shared.js',
      file_hash: 'hash-shared',
      s3_path: 'orgs/org-1/apps/com.cleanup.test/manifest/www/shared.js',
    })
    pgQuery.mockImplementation(async (query: string) => {
      if (query.includes('SELECT 1'))
        return { rows: [{ '?column?': 1 }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const response = await deleteIt(createContext(), createVersion({ r2_path: null }))

    expect(response.status).toBe(200)
    expect(pgQuery).toHaveBeenCalledWith(expect.stringContaining('id <> $4'), ['www/shared.js', 'hash-shared', 'orgs/org-1/apps/com.cleanup.test/manifest/www/shared.js', 654])
    expect(pgQuery).toHaveBeenCalledWith('DELETE FROM manifest WHERE id = $1', [654])
    expect(pgQuery).toHaveBeenCalledWith('COMMIT')
    expect(deleteObject).not.toHaveBeenCalledWith(expect.anything(), 'orgs/org-1/apps/com.cleanup.test/manifest/www/shared.js')
  })
})
