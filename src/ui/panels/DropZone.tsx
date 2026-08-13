/**
 * Import surface. It is a real `<button>` wrapping a hidden file input, so
 * click, Enter and Space all work without a keyboard handler of our own, and
 * the drop target reads as droppable (dashed boundary, lifted state on
 * dragover) rather than as decoration.
 */
import { useRef, useState, type DragEvent } from 'react';

const ACCEPT = 'image/png,image/jpeg,image/webp';

export interface DropZoneProps {
  onFile: (file: File) => void;
  disabledReason?: string | undefined;
}

export function DropZone({ onFile, disabledReason }: DropZoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const inert = Boolean(disabledReason);

  function accept(list: FileList | null): void {
    const file = list?.[0];
    if (file) onFile(file);
  }

  function onDrop(event: DragEvent<HTMLButtonElement>): void {
    event.preventDefault();
    setDragging(false);
    if (inert) return;
    accept(event.dataTransfer.files);
  }

  return (
    <section className="dropzone-wrap">
      <button
        type="button"
        className="dropzone"
        data-dragging={dragging || undefined}
        aria-disabled={inert || undefined}
        aria-describedby="dropzone-formats"
        title={disabledReason}
        onClick={() => {
          if (!inert) inputRef.current?.click();
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (!inert) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <svg className="dropzone__icon" viewBox="0 0 48 48" fill="none" aria-hidden="true">
          <rect x="6" y="10" width="36" height="28" rx="3" stroke="currentColor" strokeWidth="2" />
          <circle cx="17" cy="20" r="3" fill="currentColor" />
          <path d="M6 32 L16 22 L23 30 L30 23 L42 35" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
          <path
            d="M24 6 L24 28 M18 12 L24 6 L30 12"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className="dropzone__label">
          {dragging ? 'Release to import' : 'Drop a sprite sheet here, or press Enter to browse'}
        </span>
        <span className="dropzone__sub" id="dropzone-formats">
          {disabledReason ?? 'PNG · JPG · WEBP — everything stays in this browser'}
        </span>
      </button>
      <input
        ref={inputRef}
        className="visually-hidden"
        type="file"
        accept={ACCEPT}
        tabIndex={-1}
        onChange={(event) => {
          accept(event.currentTarget.files);
          event.currentTarget.value = '';
        }}
      />
    </section>
  );
}
