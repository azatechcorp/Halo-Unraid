import {
  Bell,
  Boxes,
  Container,
  Database,
  DatabaseBackup,
  FolderOpen,
  HardDrive,
  Layers,
  LayoutDashboard,
  MonitorPlay,
  Network,
  ScrollText,
  Settings,
  ShieldCheck,
  Users,
  Wrench,
  type Icon,
} from '@/components/icons';
import type { Role } from '@/api';

export type NavGroup = 'Overview' | 'Services' | 'Storage' | 'System';

export interface NavItem {
  path: string;
  label: string;
  shortLabel?: string;
  group: NavGroup;
  icon: Icon;
  hotkey: string;
  keywords: string;
  role?: Role;
}

export const GROUPS: readonly NavGroup[] = ['Overview', 'Services', 'Storage', 'System'] as const;

export const NAV: NavItem[] = [
  {
    path: '/',
    label: 'Dashboard',
    group: 'Overview',
    icon: LayoutDashboard,
    hotkey: 'g h',
    keywords: 'home overview cpu gpu memory ram network sensors ups apps',
  },
  {
    path: '/vms',
    label: 'Virtual machines',
    shortLabel: 'VMs',
    group: 'Services',
    icon: MonitorPlay,
    hotkey: 'g v',
    keywords: 'vm vms virtual machines kvm qemu libvirt windows linux passthrough',
  },
  {
    path: '/docker',
    label: 'Docker',
    shortLabel: 'Docker',
    group: 'Services',
    icon: Container,
    hotkey: 'g d',
    keywords: 'docker containers apps logs start stop restart update console settings prune automations autoheal diagnostics',
  },
  {
    path: '/stacks',
    label: 'Stacks',
    group: 'Services',
    icon: Boxes,
    hotkey: 'g s',
    keywords: 'compose stacks projects appstore community applications templates variables git deployment',
  },
  {
    path: '/images',
    label: 'Images',
    group: 'Services',
    icon: Layers,
    hotkey: 'g i',
    keywords: 'docker images pull prune layers tags build dockerfile buildx history',
  },
  {
    path: '/networks',
    label: 'Networks',
    group: 'Services',
    icon: Network,
    hotkey: 'g n',
    keywords: 'docker networks bridge macvlan ipvlan subnet gateway connect',
  },
  {
    path: '/volumes',
    label: 'Volumes',
    group: 'Services',
    icon: Database,
    hotkey: 'g o',
    keywords: 'docker volumes data mounts prune storage',
  },
  {
    path: '/files',
    label: 'Files',
    group: 'Storage',
    icon: FolderOpen,
    hotkey: 'g f',
    keywords: 'file manager files shares folders browse upload download edit permissions share links explorer',
  },
  {
    path: '/array',
    label: 'Array & Parity',
    shortLabel: 'Array',
    group: 'Storage',
    icon: ShieldCheck,
    hotkey: 'g a',
    keywords: 'array parity check start stop shares storage',
  },
  {
    path: '/disks',
    label: 'Disks & Health',
    shortLabel: 'Disks',
    group: 'Storage',
    icon: HardDrive,
    hotkey: 'g k',
    keywords: 'disks drives smart nvme ssd hdd temperature spin health',
  },
  {
    path: '/zfs',
    label: 'ZFS Master',
    shortLabel: 'ZFS',
    group: 'Storage',
    icon: Layers,
    hotkey: 'g z',
    keywords: 'zfs zpool master datasets snapshots arc scrub trim compression zvol pools',
  },
  {
    path: '/backups',
    label: 'Backups',
    group: 'Storage',
    icon: DatabaseBackup,
    hotkey: 'g b',
    keywords: 'backups snapshots cron schedule restore retention',
  },
  {
    path: '/tools',
    label: 'Tools',
    shortLabel: 'Tools',
    group: 'System',
    icon: Wrench,
    hotkey: 'g t',
    keywords: 'ssh terminal console shell unraid tools settings power reboot shutdown mover trim diagnostics flash backup devices iommu pci usb vfio plugins processes cpu pinning',
  },
  {
    path: '/users',
    label: 'Users & Access',
    shortLabel: 'Users',
    group: 'System',
    icon: Users,
    hotkey: 'g u',
    keywords: 'users accounts roles permissions smb share access',
  },
  {
    path: '/logs',
    label: 'Logs & Alerts',
    shortLabel: 'Logs',
    group: 'System',
    icon: ScrollText,
    hotkey: 'g l',
    keywords: 'logs syslog alerts notifications events audit trail errors',
  },
  {
    path: '/settings',
    label: 'Settings',
    group: 'System',
    icon: Settings,
    hotkey: 'g ,',
    keywords: 'settings theme appearance preferences dark light accent diagnostics connection password security two-factor 2fa totp sessions audit notifications ntfy discord telegram gotify webhook push install app pwa',
  },
];

export const TAB_PATHS = ['/', '/vms', '/docker', '/files'] as const;
export { Bell };
