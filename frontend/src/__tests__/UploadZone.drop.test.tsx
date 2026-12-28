import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, createEvent } from '@testing-library/react';
import UploadZone from '../components/UploadZone.js';
import { createTranslator } from '../i18n/i18n.js';

const en = createTranslator('en', 'en', () => {});
const unreadableText = en.t('uploadZone.unreadable');

function makeFile(content = 'hello', name = 'test.txt'): File {
  return new File([content], name, { type: 'text/plain' });
}

function fireDrop(element: Element, dataTransfer: Record<string, unknown>) {
  const event = createEvent.drop(element);
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  fireEvent(element, event);
  return event;
}

describe('UploadZone handleDrop', () => {
  it('prevents default behavior on drop', () => {
    const { container } = render(<UploadZone onFileSelect={vi.fn()} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    const event = fireDrop(dropZone, { files: [], items: [] });

    expect(event.defaultPrevented).toBe(true);
  });

  it('ignores dropped files when disabled', () => {
    const onFileSelect = vi.fn();
    const { container } = render(
      <UploadZone onFileSelect={onFileSelect} maxSize={1024} disabled />,
    );
    const dropZone = container.firstElementChild!;
    const file = makeFile();

    fireDrop(dropZone, { files: [file], items: [] });

    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.queryByText(unreadableText)).not.toBeInTheDocument();
  });

  it('selects a valid file from dataTransfer.files[0]', () => {
    const onFileSelect = vi.fn();
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;
    const file = makeFile('content', 'doc.txt');

    fireDrop(dropZone, { files: [file], items: [] });

    expect(onFileSelect).toHaveBeenCalledWith(file);
  });

  it('does not call items[0].getAsFile when dataTransfer.files[0] is present', () => {
    const onFileSelect = vi.fn();
    const getAsFile = vi.fn(() => makeFile('other', 'other.txt'));
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;
    const file = makeFile('primary', 'primary.txt');

    fireDrop(dropZone, {
      files: [file],
      items: [{ kind: 'file', getAsFile }],
    });

    expect(getAsFile).not.toHaveBeenCalled();
    expect(onFileSelect).toHaveBeenCalledWith(file);
  });

  it('rejects an oversized file dropped via dataTransfer.files[0]', () => {
    const onFileSelect = vi.fn();
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;
    const bigFile = makeFile('x', 'big.bin');
    Object.defineProperty(bigFile, 'size', { value: 1025 });

    fireDrop(dropZone, { files: [bigFile], items: [] });

    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByText(/file too large/i)).toBeInTheDocument();
  });

  it('rejects an empty file dropped via dataTransfer.files[0]', () => {
    const onFileSelect = vi.fn();
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;
    const emptyFile = makeFile('', 'empty.txt');
    Object.defineProperty(emptyFile, 'size', { value: 0 });

    fireDrop(dropZone, { files: [emptyFile], items: [] });

    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByText(/file is empty/i)).toBeInTheDocument();
  });

  it('selects a valid file from dataTransfer.items[0].getAsFile() when files is empty', () => {
    const onFileSelect = vi.fn();
    const file = makeFile('via-item', 'item.txt');
    const getAsFile = vi.fn(() => file);
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    fireDrop(dropZone, {
      files: [],
      items: [{ kind: 'file', getAsFile }],
    });

    expect(getAsFile).toHaveBeenCalledOnce();
    expect(onFileSelect).toHaveBeenCalledWith(file);
  });

  it('shows unreadable error for non-file dataTransfer item', () => {
    const onFileSelect = vi.fn();
    const getAsFile = vi.fn();
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    fireDrop(dropZone, {
      files: [],
      items: [{ kind: 'string', getAsFile }],
    });

    expect(getAsFile).not.toHaveBeenCalled();
    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByText(unreadableText)).toBeInTheDocument();
  });

  it('selects a file via webkitGetAsEntry().file() when getAsFile() returns null', () => {
    const onFileSelect = vi.fn();
    const file = makeFile('wayland', 'wayland.txt');
    const entry = {
      isFile: true,
      file: (onSuccess: (f: File) => void) => onSuccess(file),
    };
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    fireDrop(dropZone, {
      files: [],
      items: [
        {
          kind: 'file',
          getAsFile: () => null,
          webkitGetAsEntry: () => entry,
        },
      ],
    });

    expect(onFileSelect).toHaveBeenCalledWith(file);
    expect(screen.queryByText(unreadableText)).not.toBeInTheDocument();
  });

  it('shows unreadable error when webkitGetAsEntry().file() fails', () => {
    const onFileSelect = vi.fn();
    const entry = {
      isFile: true,
      file: (_onSuccess: (f: File) => void, onError: () => void) => onError(),
    };
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    fireDrop(dropZone, {
      files: [],
      items: [
        {
          kind: 'file',
          getAsFile: () => null,
          webkitGetAsEntry: () => entry,
        },
      ],
    });

    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByText(unreadableText)).toBeInTheDocument();
  });

  it('shows unreadable error when dropped entry is not a file', () => {
    const onFileSelect = vi.fn();
    const entry = {
      isFile: false,
      file: vi.fn(),
    };
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    fireDrop(dropZone, {
      files: [],
      items: [
        {
          kind: 'file',
          getAsFile: () => null,
          webkitGetAsEntry: () => entry,
        },
      ],
    });

    expect(entry.file).not.toHaveBeenCalled();
    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByText(unreadableText)).toBeInTheDocument();
  });

  it('shows unreadable error when webkitGetAsEntry() returns null', () => {
    const onFileSelect = vi.fn();
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    fireDrop(dropZone, {
      files: [],
      items: [
        {
          kind: 'file',
          getAsFile: () => null,
          webkitGetAsEntry: () => null,
        },
      ],
    });

    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByText(unreadableText)).toBeInTheDocument();
  });

  it('shows unreadable error when drop contains no files or items', () => {
    const onFileSelect = vi.fn();
    const { container } = render(<UploadZone onFileSelect={onFileSelect} maxSize={1024} />);
    const dropZone = container.firstElementChild!;

    fireDrop(dropZone, { files: [], items: [] });

    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByText(unreadableText)).toBeInTheDocument();
  });

  it('resets drag counter and drag-over state on drop', () => {
    const { container } = render(<UploadZone onFileSelect={vi.fn()} maxSize={1024} />);
    const dropZone = container.firstElementChild!;
    const initialClass = dropZone.className;

    fireEvent.dragEnter(dropZone);
    fireEvent.dragEnter(dropZone);
    fireDrop(dropZone, { files: [makeFile()], items: [] });

    expect(dropZone.className).toBe(initialClass);

    fireEvent.dragEnter(dropZone);
    fireEvent.dragLeave(dropZone);

    expect(dropZone.className).toBe(initialClass);
  });
});
