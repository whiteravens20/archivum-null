import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type * as Format from '../format.js';

// Mock formatBytes before importing Admin
vi.mock('../format.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Format>()),
  formatBytes: (n: number) => `${n} B`,
}));

describe('Admin page — deleting a vault', () => {
  const mockStats = {
    totalVaults: 1,
    activeVaults: 1,
    totalStorageBytes: 1024,
    totalStorageMB: 0.001,
    storageQuotaBytes: 0,
  };

  const mockVersion = {
    current: '1.0.0',
    latest: null,
    updateAvailable: null,
    releaseUrl: null,
    compareUrl: null,
    publishedAt: null,
    checkedAt: null,
    enabled: false,
    error: null,
    uptime: 60,
  };

  const vault = {
    vaultId: 'vault-1',
    ciphertextSize: 1024,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_086_400_000,
    remainingDownloads: 3,
    maxDownloads: 5,
  };

  function ok(body: unknown) {
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => Promise.resolve(body),
    });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  async function loginAndConfirmDelete() {
    const { default: Admin } = await import('../pages/Admin.js');
    render(<Admin />);

    fireEvent.change(screen.getByPlaceholderText('Username'), {
      target: { value: 'admin' },
    });
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByText('Login'));

    await screen.findByText(vault.vaultId);
    fireEvent.click(screen.getByText('Delete'));
    fireEvent.click(screen.getByText('Yes'));
  }

  it('shows an error when deleting a vault fails with a network error', async () => {
    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/admin/stats') return ok(mockStats);
      if (url === '/api/admin/vaults') return ok([vault]);
      if (url === '/api/admin/version') return ok(mockVersion);
      if (url === `/api/admin/vaults/${vault.vaultId}` && init?.method === 'DELETE') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return ok({});
    }) as unknown as typeof globalThis.fetch;

    await loginAndConfirmDelete();

    expect(
      await screen.findByText(
        'Could not get an answer from the server. Is the backend container running?',
      ),
    ).toBeInTheDocument();
  });

  it('shows authentication failed and signs out when deleting a vault returns 401', async () => {
    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/admin/stats') return ok(mockStats);
      if (url === '/api/admin/vaults') return ok([vault]);
      if (url === '/api/admin/version') return ok(mockVersion);
      if (url === `/api/admin/vaults/${vault.vaultId}` && init?.method === 'DELETE') {
        return Promise.resolve({
          ok: false,
          status: 401,
          headers: new Headers(),
          json: () => Promise.resolve({}),
        });
      }
      return ok({});
    }) as unknown as typeof globalThis.fetch;

    await loginAndConfirmDelete();

    await waitFor(() => {
      expect(screen.getByText('Authentication failed')).toBeInTheDocument();
    });
    expect(screen.getByText('Login')).toBeInTheDocument();
  });

  it('refreshes the vault list when deleting a vault succeeds', async () => {
    let vaults = [vault];
    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/admin/stats') return ok({ ...mockStats, activeVaults: vaults.length });
      if (url === '/api/admin/vaults') return ok(vaults);
      if (url === '/api/admin/version') return ok(mockVersion);
      if (url === `/api/admin/vaults/${vault.vaultId}` && init?.method === 'DELETE') {
        vaults = [];
        return ok({});
      }
      return ok({});
    }) as unknown as typeof globalThis.fetch;

    await loginAndConfirmDelete();

    expect(await screen.findByText('No active vaults')).toBeInTheDocument();
  });

  /** The panel on a server that answers a deletion with `status`. */
  function serverThatAnswers(status: number, vaults: () => (typeof vault)[]) {
    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/admin/stats') return ok(mockStats);
      if (url === '/api/admin/vaults') return ok(vaults());
      if (url === '/api/admin/version') return ok(mockVersion);
      if (init?.method === 'DELETE') {
        return Promise.resolve({
          ok: status < 400,
          status,
          headers: new Headers(),
          json: () => Promise.resolve({}),
        });
      }
      return ok({});
    }) as unknown as typeof globalThis.fetch;
  }

  it('says that the vault was not deleted, beside the list that still has it', async () => {
    serverThatAnswers(500, () => [vault]);

    await loginAndConfirmDelete();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The vault was not deleted (error 500). Try again.',
    );
    expect(screen.getByText(vault.vaultId)).toBeInTheDocument();
  });

  it('takes that back when the next try goes through', async () => {
    serverThatAnswers(500, () => [vault]);
    await loginAndConfirmDelete();
    await screen.findByRole('alert');

    serverThatAnswers(200, () => []);
    fireEvent.click(screen.getByText('Delete'));
    fireEvent.click(screen.getByText('Yes'));

    expect(await screen.findByText('No active vaults')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('refreshes the list for a vault that was gone already', async () => {
    let vaults = [vault];
    serverThatAnswers(404, () => vaults);
    const { default: Admin } = await import('../pages/Admin.js');
    render(<Admin />);
    fireEvent.change(screen.getByPlaceholderText('Username'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByText('Login'));
    await screen.findByText(vault.vaultId);
    vaults = [];

    fireEvent.click(screen.getByText('Delete'));
    fireEvent.click(screen.getByText('Yes'));

    expect(await screen.findByText('No active vaults')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
