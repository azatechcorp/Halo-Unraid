// Builds a realistic Unraid host filesystem (emhttp state, /boot/config, /sys, /proc,
// syslog, libvirt XML, shares) in a temporary directory for API and E2E tests.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { shaCrypt } from '../server/shacrypt.mjs';

export const ROOT_PASSWORD = 'Unraid-Root-1';

export function buildFixtures(root) {
  fs.rmSync(root, { recursive: true, force: true });

  const write = (rel, text) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  const toIni = (obj) =>
    `${Object.entries(obj)
      .map(
        ([sec, kv]) =>
          `["${sec}"]\n${Object.entries(kv)
            .map(([k, v]) => `${k}="${v}"`)
            .join('\n')}`,
      )
      .join('\n')}\n`;

  const TB = 1e12 / 1024;
  const nowSec = Math.floor(Date.now() / 1000);

  write(
    'emhttp/var.ini',
    `${Object.entries({
      version: '7.2.0',
      NAME: 'Tower',
      COMMENT: 'Home Media Server',
      SYS_MODEL: 'Custom NAS',
      regTy: 'Pro',
      regTo: 'Test Owner',
      regGUID: '1234-5678-ABCD-9876',
      timeZone: 'Europe/Zagreb',
      mdState: 'STARTED',
      fsState: 'Started',
      csrf_token: 'CSRF123TOKEN',
      hot: '45',
      max: '55',
      startArray: 'yes',
      spindownDelay: '30',
      defaultFsType: 'xfs',
      md_write_method: 'auto',
      USE_SSH: 'yes',
      PORTSSH: '22',
      USE_SSL: 'auto',
      PORT: '80',
      PORTSSL: '443',
      shareSMBEnabled: 'yes',
      shareNFSEnabled: 'no',
      shareMoverSchedule: '40 3 * * *',
      mdResync: '0',
      mdResyncPos: '0',
      mdResyncSize: '0',
      mdResyncDt: '0',
      mdResyncDb: '0',
      mdResyncCorr: '0',
      mdResyncAction: 'check P',
      sbSynced: String(nowSec - 12 * 86400 - 90000),
      sbSynced2: String(nowSec - 12 * 86400),
      sbSyncErrs: '0',
      sbSyncExit: '0',
    })
      .map(([k, v]) => `${k}="${v}"`)
      .join('\n')}\n`,
  );

  const mkDisk = (overrides) => ({
    idx: '0',
    rotational: '1',
    spundown: '0',
    color: 'green-on',
    numReads: '184213',
    numWrites: '99102',
    numErrors: '0',
    transport: 'ata',
    fsType: 'xfs',
    status: 'DISK_OK',
    ...overrides,
  });

  write(
    'emhttp/disks.ini',
    toIni({
      parity: mkDisk({
        name: 'parity',
        type: 'Parity',
        device: 'sdb',
        id: 'ST20000NM007D-3DJ103_ZVT0ABCD',
        size: String(Math.round(20 * TB)),
        temp: '36',
        fsType: '',
      }),
      disk1: mkDisk({
        name: 'disk1',
        type: 'Data',
        device: 'sdc',
        id: 'WDC_WUH721816ALE6L4_2BKXYZ01',
        size: String(Math.round(16 * TB)),
        fsSize: String(Math.round(16 * TB)),
        fsFree: String(Math.round(3.2 * TB)),
        temp: '35',
      }),
      disk2: mkDisk({
        name: 'disk2',
        type: 'Data',
        device: 'sdd',
        id: 'WDC_WD80EFZZ-68BTXN0_WD-CA0HXYZ',
        size: String(Math.round(8 * TB)),
        fsSize: String(Math.round(8 * TB)),
        fsFree: String(Math.round(0.4 * TB)),
        temp: '41',
        numErrors: '2',
      }),
      disk3: mkDisk({
        name: 'disk3',
        type: 'Data',
        device: 'sde',
        id: 'TOSHIBA_MG08ACA16TE_71X0A0AB',
        size: String(Math.round(16 * TB)),
        fsSize: String(Math.round(16 * TB)),
        fsFree: String(Math.round(11 * TB)),
        temp: '*',
        spundown: '1',
        color: 'green-blink',
      }),
      disk4: {
        idx: '4',
        name: 'disk4',
        type: 'Data',
        device: '',
        status: 'DISK_NP',
        color: 'grey-off',
      },
      cache: mkDisk({
        name: 'cache',
        type: 'Cache',
        device: 'nvme0n1',
        id: 'Samsung_SSD_990_PRO_2TB_S7KHNJ0W123',
        size: String(Math.round(2 * TB)),
        fsSize: String(Math.round(2 * TB)),
        fsFree: String(Math.round(1.1 * TB)),
        temp: '47',
        rotational: '0',
        transport: 'nvme',
        fsType: 'zfs',
      }),
      flash: mkDisk({
        name: 'flash',
        type: 'Flash',
        device: 'sda',
        id: 'SanDisk_Cruzer_Fit_4C530001',
        size: '30031872',
        fsSize: '30015488',
        fsFree: '28700000',
        temp: '*',
        rotational: '0',
        transport: 'usb',
        fsType: 'vfat',
      }),
    }),
  );

  write(
    'emhttp/smart/disk2',
    `smartctl 7.4 2023-08-01 r5530 [x86_64-linux-6.12.24-Unraid] (local build)
=== START OF READ SMART DATA SECTION ===
SMART Attributes Data Structure revision number: 16
ID# ATTRIBUTE_NAME          FLAG     VALUE WORST THRESH TYPE      UPDATED  WHEN_FAILED RAW_VALUE
  1 Raw_Read_Error_Rate     0x002f   200   200   051    Pre-fail  Always       -       0
  5 Reallocated_Sector_Ct   0x0033   199   199   140    Pre-fail  Always       -       8
  9 Power_On_Hours          0x0032   052   052   000    Old_age   Always       -       35120
194 Temperature_Celsius     0x0022   109   099   000    Old_age   Always       -       41
197 Current_Pending_Sector  0x0032   200   200   000    Old_age   Always       -       0
199 UDMA_CRC_Error_Count    0x0032   200   200   000    Old_age   Always       -       0
`,
  );

  write(
    'emhttp/smart/cache',
    `=== START OF SMART DATA SECTION ===
SMART overall-health self-assessment test result: PASSED
Critical Warning:                   0x00
Temperature:                        47 Celsius
Available Spare:                    100%
Percentage Used:                    3%
Power On Hours:                     9,812
Unsafe Shutdowns:                   14
Media and Data Integrity Errors:    0
`,
  );

  write(
    'emhttp/shares.ini',
    toIni({
      appdata: {
        name: 'appdata',
        comment: 'Container data',
        useCache: 'only',
        cachePool: 'cache',
      },
      media: {
        name: 'media',
        comment: 'Movies and TV',
        useCache: 'yes',
        cachePool: 'cache',
      },
      documents: {
        name: 'documents',
        comment: 'Paperwork',
        useCache: 'no',
      },
    }),
  );

  write(
    'emhttp/sec.ini',
    toIni({
      appdata: { export: '-', security: 'public' },
      media: { export: 'e', security: 'secure', readList: 'maja', writeList: 'ante' },
      documents: { export: 'e', security: 'private', readList: 'maja', writeList: 'ante' },
    }),
  );

  write(
    'emhttp/users.ini',
    toIni({
      root: { idx: '0', name: 'root', desc: 'Console and webGui login account' },
      ante: { idx: '1', name: 'ante', desc: 'Owner' },
      maja: { idx: '2', name: 'maja', desc: 'Family' },
    }),
  );

  write(
    'boot-config/parity-checks.log',
    `${[
      '2026 Jun  1 02:00:01|94211|212337817|0|3|check P|19531250000',
      '2026 Jul  1 02:00:01|35100|210000000|-4|0|check P|19531250000',
      '2026 Aug  1 02:00:01|93661|213537817|0|0|check P|19531250000',
    ].join('\n')}\n`,
  );

  const hash = shaCrypt(ROOT_PASSWORD, '$6$fixtureSalt$');
  write('boot-config/shadow', `root:${hash}:19000:0:99999:7:::\nante:!:19000::::::\n`);
  write('boot-config/Pro.key', 'SECRET-LICENSE-BYTES-DO-NOT-EXPORT');
  write(
    'boot-config/ident.cfg',
    'NAME="Tower"\nCOMMENT="Home Media Server"\nSYS_MODEL="Custom NAS"\ntimeZone="Europe/Zagreb"\nUSE_NTP="yes"\nNTP_SERVER1="pool.ntp.org"\nWORKGROUP="WORKGROUP"\nLOCAL_TLD="local"\nUSE_SSL="auto"\nPORT="80"\nPORTSSL="443"\nUSE_SSH="yes"\nPORTSSH="22"\nUSE_TELNET="no"\n',
  );
  write(
    'boot-config/disk.cfg',
    'startArray="yes"\nspindownDelay="30"\ndefaultFsType="xfs"\nshutdownTimeout="90"\nmd_write_method="auto"\n',
  );
  write(
    'boot-config/share.cfg',
    'shareUser="e"\nshareSMBEnabled="yes"\nshareNFSEnabled="no"\nshareMoverLogging="no"\nshareMoverSchedule="40 3 * * *"\nshareAvahiEnabled="yes"\n',
  );
  write(
    'boot-config/docker.cfg',
    'DOCKER_ENABLED="yes"\nDOCKER_IMAGE_FILE="/mnt/user/system/docker/docker.img"\nDOCKER_IMAGE_SIZE="40"\nDOCKER_CUSTOM_NETWORKS="eth0"\nDOCKER_ALLOW_ACCESS="yes"\nDOCKER_LOG_ROTATION="yes"\nDOCKER_LOG_SIZE="50m"\nDOCKER_LOG_FILES="1"\n',
  );
  write(
    'boot-config/domain.cfg',
    'SERVICE="enable"\nIMAGE_FILE="/mnt/user/system/libvirt/libvirt.img"\nMEDIADIR="/mnt/user/domains/"\nISODIR="/mnt/user/isos/"\nBRNAME="br0"\n',
  );
  write(
    'boot-config/network.cfg',
    'IFNAME="br0"\nUSE_DHCP="no"\nIPADDR="192.168.1.10"\nNETMASK="255.255.255.0"\nGATEWAY="192.168.1.1"\nDNS_SERVER1="192.168.1.1"\nBONDING="no"\nBRIDGING="yes"\nMTU="1500"\n',
  );
  write('boot-config/go', '#!/bin/bash\n# Start the Management Utility\n/usr/local/sbin/emhttp &\n');
  write('boot-config/smb-extra.conf', '[global]\nmin protocol = SMB2\n');
  write('boot-config/vfio-pci.cfg', 'BIND=0000:01:00.1|10de:228b\n');
  write(
    'boot-config/plugins/dynamix/mover.cron',
    '# Generated mover schedule:\n40 3 * * * /usr/local/sbin/mover start |& logger -t move\n',
  );
  write(
    'boot-config/plugins/community.applications.plg',
    `<?xml version='1.0' standalone='yes'?>\n<!DOCTYPE PLUGIN [\n<!ENTITY name "community.applications">\n<!ENTITY author "Andrew Zawadzki">\n<!ENTITY version "2026.01.15">\n<!ENTITY launch "Apps">\n<!ENTITY support "https://forums.unraid.net/topic/38582-plug-in-community-applications/">\n]>\n<PLUGIN name="&name;" author="&author;" version="&version;" launch="&launch;" support="&support;"></PLUGIN>\n`,
  );
  write('boot-config/plugins/user.scripts/scripts/nightly_check/name', 'Nightly Health Check\n');
  write(
    'boot-config/plugins/user.scripts/scripts/nightly_check/description',
    'Quick sanity check script\n',
  );
  write(
    'boot-config/plugins/user.scripts/scripts/nightly_check/script',
    '#!/bin/bash\necho "all good"\n',
  );

  // PCI & IOMMU sysfs directories contain colons, which NTFS rejects on Windows.
  if (process.platform !== 'win32') {
    write('sys/bus/pci/devices/0000:01:00.0/vendor', '0x10de\n');
    write('sys/bus/pci/devices/0000:01:00.0/device', '0x2489\n');
    write('sys/bus/pci/devices/0000:01:00.0/class', '0x030000\n');
    write('sys/bus/pci/devices/0000:01:00.1/vendor', '0x10de\n');
    write('sys/bus/pci/devices/0000:01:00.1/device', '0x228b\n');
    write('sys/bus/pci/devices/0000:01:00.1/class', '0x040300\n');
    write('sys/bus/pci/devices/0000:04:00.0/vendor', '0x8086\n');
    write('sys/bus/pci/devices/0000:04:00.0/device', '0x15f3\n');
    write('sys/bus/pci/devices/0000:04:00.0/class', '0x020000\n');
    write('sys/kernel/iommu_groups/12/devices/0000:01:00.0', '');
    write('sys/kernel/iommu_groups/12/devices/0000:01:00.1', '');
    write('sys/kernel/iommu_groups/14/devices/0000:04:00.0', '');
  }

  write('sys/bus/usb/devices/1-1/idVendor', '0781\n');
  write('sys/bus/usb/devices/1-1/idProduct', '5571\n');
  write('sys/bus/usb/devices/1-1/busnum', '1\n');
  write('sys/bus/usb/devices/1-1/devnum', '2\n');
  write('sys/bus/usb/devices/1-1/manufacturer', 'SanDisk\n');
  write('sys/bus/usb/devices/1-1/product', 'Cruzer Fit\n');
  write('sys/bus/usb/devices/1-1/speed', '480\n');

  write('sys/devices/system/cpu/cpu0/cpufreq/scaling_governor', 'ondemand\n');
  write(
    'sys/devices/system/cpu/cpu0/cpufreq/scaling_available_governors',
    'performance powersave ondemand schedutil\n',
  );
  write('sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq', '3800000\n');
  write('sys/devices/system/cpu/cpu0/cpufreq/scaling_min_freq', '2200000\n');
  write('sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq', '5700000\n');
  write('sys/class/dmi/id/bios_vendor', 'American Megatrends Inc.\n');
  write('sys/class/dmi/id/bios_version', '2.10\n');
  write('sys/class/dmi/id/bios_date', '06/14/2025\n');
  write('sys/class/dmi/id/board_vendor', 'ASRock\n');
  write('sys/class/dmi/id/board_name', 'B650D4U\n');

  const writeHwmon = (n, name, files) => {
    write(`sys/class/hwmon/hwmon${n}/name`, `${name}\n`);
    for (const [k, v] of Object.entries(files)) {
      write(`sys/class/hwmon/hwmon${n}/${k}`, `${v}\n`);
    }
  };
  writeHwmon(0, 'k10temp', {
    temp1_input: '52125',
    temp1_label: 'Tctl',
    temp3_input: '44000',
    temp3_label: 'Tccd1',
  });
  writeHwmon(1, 'nct6798', {
    temp1_input: '38000',
    temp1_label: 'SYSTIN',
    fan1_input: '1150',
    fan1_label: 'CPU fan',
    fan2_input: '860',
    fan3_input: '0',
  });
  writeHwmon(2, 'nvme', {
    temp1_input: '46850',
    temp1_label: 'Composite',
    temp1_crit: '84850',
  });

  for (const nic of ['eth0', 'bond0', 'br0']) {
    write(`sys/class/net/${nic}/operstate`, 'up\n');
    write(`sys/class/net/${nic}/speed`, nic === 'eth0' ? '2500\n' : '-1\n');
  }

  const now = new Date();
  const stamp = (d) =>
    `${d.toLocaleString('en-US', { month: 'short' })} ${String(d.getDate()).padStart(2, ' ')} ${d.toTimeString().slice(0, 8)}`;
  const sampleMsgs = [
    ['kernel', 'md: recovery thread: check P ...'],
    ['emhttpd', 'spinning down /dev/sde'],
    ['kernel', 'ata6: hard resetting link'],
    ['sshd[1234]', 'Accepted publickey for root from 10.0.1.54 port 51322 ssh2'],
    ['sshd[2211]', 'error: maximum authentication attempts exceeded for root from 45.95.147.2'],
    ['root', 'Fix Common Problems: Warning: Docker application plex has an update available'],
    ['kernel', 'XFS (md1p1): Ending clean mount'],
    ['smartd[901]', 'Device: /dev/sdd [SAT], 8 Currently unreadable (pending) sectors'],
    ['kernel', 'br0: port 2(vethabc) entered forwarding state'],
    ['emhttpd', 'read SMART /dev/sdd'],
    ['crond[1411]', 'exit status 1 from user root /usr/local/sbin/mover &> /dev/null'],
  ];
  const logLines = [];
  for (let i = 400; i > 0; i--) {
    const [src, msg] = sampleMsgs[i % sampleMsgs.length];
    logLines.push(
      `${stamp(new Date(now.getTime() - i * 37_000))} Tower ${src}: ${msg}${i % 7 === 0 ? ` (#${i})` : ''}`,
    );
  }
  write('log/syslog', `${logLines.join('\n')}\n`);

  const vmXml = (name, uuid, memKiB, vcpu, os, extra = '') => `<domain type='kvm'>
  <name>${name}</name>
  <uuid>${uuid}</uuid>
  <metadata><vmtemplate xmlns="unraid" name="${os}" icon="windows11.png" os="${os.toLowerCase()}"/></metadata>
  <memory unit='KiB'>${memKiB}</memory>
  <vcpu placement='static'>${vcpu}</vcpu>
  <devices>
    <disk type='file' device='disk'><source file='/mnt/user/domains/${name}/vdisk1.img'/><target dev='hdc' bus='virtio'/></disk>
    <disk type='file' device='cdrom'><source file='/mnt/user/isos/virtio.iso'/><target dev='hdb' bus='sata'/></disk>
    <interface type='bridge'><mac address='52:54:00:12:34:56'/><source bridge='br0'/></interface>
    <graphics type='vnc' port='5900' autoport='yes' websocket='5700'/>
    ${extra}
  </devices>
</domain>`;

  write(
    'libvirt/qemu/Windows 11.xml',
    vmXml(
      'Windows 11',
      '1111-aaaa',
      16777216,
      8,
      'Windows 11',
      "<hostdev mode='subsystem' type='pci'><source><address bus='0x01'/></source></hostdev>",
    ).replace(
      '</vcpu>',
      "</vcpu>\n  <cputune><vcpupin vcpu='0' cpuset='2'/><vcpupin vcpu='1' cpuset='3'/></cputune>",
    ),
  );
  write('libvirt/qemu/Home Assistant OS.xml', vmXml('Home Assistant OS', '2222-bbbb', 4194304, 2, 'Linux'));
  write('libvirt/qemu/autostart/Home Assistant OS.xml', '');

  write('mnt/user/appdata/plex/Preferences.xml', '<Preferences MachineIdentifier="abc"/>\n');
  write('mnt/user/appdata/nextcloud/config.php', "<?php $CONFIG = array('instanceid' => 'x');\n");
  write('mnt/user/appdata/nextcloud/cache/tmpfile.tmp', 'skip me\n');
  fs.writeFileSync(path.join(root, 'mnt/user/appdata/plex/library.db'), Buffer.alloc(3 * 2 ** 20, 7));
  fs.mkdirSync(path.join(root, 'mnt/user/backups'), { recursive: true });
  write('mnt/disk1/media/movie.mkv', 'frames');
  write('mnt/user/media/movie.mkv', 'frames');

  const nvOut = [
    '0, NVIDIA GeForce RTX 3060 Ti, 37, 2210, 8192, 54, 96.40, 1, 00000000:01:00.0',
    '1, NVIDIA GeForce RTX 4060 Ti, 3, 412, 16380, 41, [N/A], 0, 00000000:02:00.0',
  ];
  write('bin/nvidia-smi', `#!/bin/sh\necho "${nvOut[0]}"\necho "${nvOut[1]}"\n`);
  try {
    fs.chmodSync(path.join(root, 'bin/nvidia-smi'), 0o755);
  } catch {
    // Ignore chmod on Windows
  }
  write('bin/nvidia-smi.mjs', `process.stdout.write(${JSON.stringify(`${nvOut.join('\n')}\n`)});\n`);

  write(
    'proc/spl/kstat/zfs/arcstats',
    [
      '12 1 0x01 120 120 120 120',
      'name                            type data',
      'hits                            4    940000',
      'misses                          4    60000',
      'demand_data_hits                4    720000',
      'demand_data_misses              4    40000',
      'demand_metadata_hits            4    180000',
      'demand_metadata_misses          4    10000',
      'prefetch_data_hits              4    40000',
      'prefetch_data_misses            4    10000',
      'size                            4    6442450944',
      'c                               4    8589934592',
      'c_min                           4    1073741824',
      'c_max                           4    17179869184',
      'mfu_size                        4    3865470566',
      'mru_size                        4    2147483648',
      'l2_size                         4    0',
      'l2_hits                         4    0',
      'l2_misses                       4    0',
    ].join('\n') + '\n',
  );
  write('proc/spl/kstat/zfs/cache/state', 'ONLINE\n');
  write(
    'boot-config/plugins/zfs.master/zfs.master.cfg',
    'datasets_exclusion="/docker/"\ndefault_snapshot_pattern="%Y-%m-%d_%H-%M-%S"\ndestructive_mode="no"\n',
  );

  write(
    'proc/stat',
    `${[
      'cpu  482100 1200 142300 3210000 38500 0 9400 0 0 0',
      'cpu0 64000 100 19000 390000 5000 0 1200 0 0 0',
      'cpu1 58000 120 17500 402000 4100 0 1100 0 0 0',
      'cpu2 72000 150 22000 381000 6200 0 1300 0 0 0',
      'cpu3 51000 100 16000 412000 4500 0 1000 0 0 0',
      'cpu4 69000 180 18500 395000 5300 0 1200 0 0 0',
      'cpu5 48000 110 15100 421000 3900 0 950 0 0 0',
      'cpu6 61000 220 17200 401000 4800 0 1350 0 0 0',
      'cpu7 59100 220 17000 408000 4700 0 1300 0 0 0',
    ].join('\n')}\n`,
  );
  write(
    'proc/meminfo',
    `${[
      'MemTotal:       67108864 kB',
      'MemFree:        24576000 kB',
      'MemAvailable:   45088768 kB',
      'Buffers:         2097152 kB',
      'Cached:         16777216 kB',
      'SReclaimable:    2097152 kB',
      'SwapTotal:       8388608 kB',
      'SwapFree:        8126464 kB',
    ].join('\n')}\n`,
  );
  write('proc/spl/kstat/zfs/arcstats', 'size                            4    6442450944\n');
  write(
    'proc/cpuinfo',
    Array.from({ length: 8 }, (_, i) =>
      [
        `processor\t: ${i}`,
        'model name\t: AMD Ryzen 9 7950X 16-Core Processor',
        'cpu MHz\t\t: 4450.000',
        'physical id\t: 0',
        `core id\t\t: ${Math.floor(i / 2)}`,
        '',
      ].join('\n'),
    ).join('\n'),
  );
  write('proc/uptime', '259200.42 1812000.10\n');
  write('proc/loadavg', '1.24 0.98 0.85 2/612 4242\n');
  write(
    'proc/cmdline',
    'BOOT_IMAGE=/bzimage initrd=/bzroot isolcpus=6-7 pcie_acs_override=downstream\n',
  );
  write(
    'proc/101/stat',
    '101 (emhttpd) S 1 101 101 0 -1 4194560 1200 0 0 0 420 110 0 0 20 0 4 0 100 0 0\n',
  );
  write('proc/101/status', 'Name:\temhttpd\nUid:\t0\t0\t0\t0\nVmRSS:\t24576 kB\n');
  write('proc/101/cmdline', '/usr/local/sbin/emhttpd\0');
  write('proc/sys/kernel/hostname', 'Tower\n');
  write('proc/sys/kernel/osrelease', '6.12.24-Unraid\n');
  write(
    'proc/net/dev',
    `${[
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '  eth0: 18429104210 14210000 0 0 0 0 0 0 9241008120 8420000 0 0 0 0 0 0',
    ].join('\n')}\n`,
  );
  write(
    'proc/diskstats',
    `${[
      '   8       0 sdc 184213 0 8240120 42100 99102 0 4120400 28400 0 31000 70500',
      ' 259       0 nvme0n1 512000 0 18420000 18200 312000 0 12410000 14200 0 19000 32400',
    ].join('\n')}\n`,
  );

  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  return root;
}

/**
 * Pure-Node ZIP reader & integrity validator (EOCD, Central Directory, Local Headers,
 * optional Data Descriptor, stored/deflate payload, length & CRC32).
 */
export function verifyZip(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 22) throw new Error(`ZIP too short (${buf.length} bytes)`);

  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP missing End of Central Directory');

  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > eocd) throw new Error('ZIP Central Directory out of bounds');

  const files = new Map();
  let off = cdOffset;
  for (let idx = 0; idx < entryCount; idx++) {
    if (off + 46 > cdOffset + cdSize || buf.readUInt32LE(off) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header at entry ${idx}`);
    }
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;

    if (localOff + 30 > cdOffset || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error(`Invalid local header for ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const lName = buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8');
    if (lName !== name) throw new Error(`Local/CD filename mismatch: ${lName} vs ${name}`);

    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) throw new Error(`Entry payload out of bounds for ${name}`);

    const raw = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`Unsupported ZIP method ${method} for ${name}`);

    if (data.length !== uncompSize) {
      throw new Error(`Size mismatch for ${name}: ${data.length} vs ${uncompSize}`);
    }
    const actualCrc = zlib.crc32(data) >>> 0;
    if (actualCrc !== crc) {
      throw new Error(`CRC32 mismatch for ${name}: ${actualCrc.toString(16)} vs ${crc.toString(16)}`);
    }
    if (flags & 0x08) {
      let dOff = dataEnd;
      if (dOff + 16 <= cdOffset && buf.readUInt32LE(dOff) === 0x08074b50) dOff += 4;
      if (dOff + 12 > cdOffset) throw new Error(`Truncated data descriptor for ${name}`);
      if (
        buf.readUInt32LE(dOff) !== crc ||
        buf.readUInt32LE(dOff + 4) !== compSize ||
        buf.readUInt32LE(dOff + 8) !== uncompSize
      ) {
        throw new Error(`Data descriptor mismatch for ${name}`);
      }
    }
    files.set(name, data);
  }

  const names = [...files.keys()].sort();
  return {
    names,
    files,
    readText: (name) => {
      const b = files.get(name);
      if (!b) throw new Error(`Missing ZIP entry: ${name}`);
      return b.toString('utf8');
    },
  };
}
