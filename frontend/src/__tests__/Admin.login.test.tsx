import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type * as Format from '../format.js';

// Mock formatBytes before importing Admin
vi.mock('../format.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Format>()),
  formatBytes: (n: number) => `${n} B`,
}));

describe('Admin page — non-Latin1 credentials', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('should UTF-8 encode and submit login with non-Latin1 credentials', async () => {
    const mockStats = {
      totalVaults: 10,
      activeVaults: 3,
      totalStorageBytes: 5000,
      totalStorageMB: 0.005,
      storageQuotaBytes: 0,
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(mockStats),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      });
    globalThis.fetch = fetchMock;

    const bytes = new TextEncoder().encode('admin:hasło');
    const expectedToken = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));

    const { default: Admin } = await import('../pages/Admin.js');
    render(<Admin />);

    fireEvent.change(screen.getByPlaceholderText('Username'), {
      target: { value: 'admin' },
    });
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 'hasło' },
    });
    fireEvent.click(screen.getByText('Login'));

    await waitFor(() => {
      expect(screen.getByText('3')).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/stats', {
      headers: { Authorization: `Basic ${expectedToken}` },
    });
  });
});
