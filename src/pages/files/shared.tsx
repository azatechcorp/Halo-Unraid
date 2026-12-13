import type { FileKind } from '@/api';
import { cn } from '@/lib/format';
import {
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileText,
  FileVideo,
  Folder,
} from '@/components/icons';

export const join = (...parts: string[]) => parts.filter(Boolean).join('/');
export const parentOf = (path: string) => path.split('/').slice(0, -1).join('/');
export const baseName = (path: string) => path.split('/').pop() ?? path;
export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const PAGE = 200;

const KIND_ICON: Record<FileKind, typeof FileIcon> = {
  folder: Folder,
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  pdf: FileText,
  archive: FileArchive,
  text: FileCode,
  file: FileIcon,
};

const KIND_TINT: Record<FileKind, string> = {
  folder: 'text-accent',
  image: 'text-[#f472b6]',
  video: 'text-[#fb923c]',
  audio: 'text-[#34d399]',
  pdf: 'text-danger',
  archive: 'text-warn',
  text: 'text-info',
  file: 'text-subtle',
};

export function FileGlyph({ kind, className }: { kind: FileKind; className?: string }) {
  const Icon = KIND_ICON[kind] ?? FileIcon;
  return <Icon className={cn('flex-none', KIND_TINT[kind], className)} aria-hidden />;
}

export const previewable = (kind: FileKind) => kind !== 'archive' && kind !== 'folder';
export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;
