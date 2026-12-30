/**
 * A file dragged over the zone while an upload is under way, and another once it is over.
 */

import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import UploadZone from '../components/UploadZone.js';
import { createTranslator } from '../i18n/i18n.js';

const { t } = createTranslator('en', 'en', () => {});

describe('a file dragged over the zone after one that was dragged while it was closed', () => {
  it('is invited as any other', () => {
    const zone = (disabled: boolean) => (
      <UploadZone onFileSelect={() => {}} maxSize={1000} disabled={disabled} />
    );
    const { rerender } = render(zone(true));
    fireEvent.dragEnter(screen.getByRole('button'));
    fireEvent.dragLeave(screen.getByRole('button'));

    rerender(zone(false));
    fireEvent.dragEnter(screen.getByRole('button'));

    expect(screen.getByText(t('uploadZone.dropHere'))).toBeInTheDocument();
  });
});
