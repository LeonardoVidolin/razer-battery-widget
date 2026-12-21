# Probe: read Razer battery straight from the device over HID (no Synapse logs).
#
# 1. Lists every HID collection with Razer's vendor id (0x1532) and its report sizes.
# 2. On collections with a 90-byte feature report (Razer's control protocol, the one
#    OpenRazer documents), sends the read-only "get battery" (0x07/0x80) and
#    "get charging" (0x07/0x84) requests, trying the known transaction ids.
# 3. With -Listen, passively reads input reports from vendor-defined collections for a
#    few seconds (headsets may push battery there instead).
#
# Nothing is written to the device except those two read requests.
param(
  [switch]$Listen,
  [int]$ListenSeconds = 4
)

$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class RzProbe {
  [StructLayout(LayoutKind.Sequential)]
  struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }
  [StructLayout(LayoutKind.Sequential)]
  struct HIDD_ATTRIBUTES { public int Size; public ushort VendorID; public ushort ProductID; public ushort VersionNumber; }
  [StructLayout(LayoutKind.Sequential)]
  struct HIDP_CAPS {
    public ushort Usage, UsagePage, InputReportByteLength, OutputReportByteLength, FeatureReportByteLength;
    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)] public ushort[] Reserved;
    public ushort NumberLinkCollectionNodes, NumberInputButtonCaps, NumberInputValueCaps, NumberInputDataIndices,
      NumberOutputButtonCaps, NumberOutputValueCaps, NumberOutputDataIndices,
      NumberFeatureButtonCaps, NumberFeatureValueCaps, NumberFeatureDataIndices;
  }

  [DllImport("hid.dll")] static extern void HidD_GetHidGuid(out Guid g);
  [DllImport("hid.dll")] static extern bool HidD_GetAttributes(SafeFileHandle h, ref HIDD_ATTRIBUTES a);
  [DllImport("hid.dll")] static extern bool HidD_GetPreparsedData(SafeFileHandle h, out IntPtr p);
  [DllImport("hid.dll")] static extern bool HidD_FreePreparsedData(IntPtr p);
  [DllImport("hid.dll")] static extern int HidP_GetCaps(IntPtr p, ref HIDP_CAPS c);
  [DllImport("hid.dll")] static extern bool HidD_SetFeature(SafeFileHandle h, byte[] b, int len);
  [DllImport("hid.dll")] static extern bool HidD_GetFeature(SafeFileHandle h, byte[] b, int len);
  [DllImport("setupapi.dll", SetLastError = true)] static extern IntPtr SetupDiGetClassDevsW(ref Guid g, IntPtr e, IntPtr hwnd, int flags);
  [DllImport("setupapi.dll", SetLastError = true)] static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr info, ref Guid g, int idx, ref SP_DEVICE_INTERFACE_DATA d);
  [DllImport("setupapi.dll", SetLastError = true)] static extern bool SetupDiGetDeviceInterfaceDetailW(IntPtr set, ref SP_DEVICE_INTERFACE_DATA d, IntPtr buf, int size, out int req, IntPtr info);
  [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);

  public class Coll {
    public string Path; public ushort Pid; public ushort UsagePage; public ushort Usage;
    public int InLen; public int OutLen; public int FeatLen;
  }

  static SafeFileHandle Open(string path, uint access, uint flags) {
    return CreateFileW(path, access, 3 /* share r|w */, IntPtr.Zero, 3 /* OPEN_EXISTING */, flags, IntPtr.Zero);
  }

  public static List<Coll> Enumerate() {
    var list = new List<Coll>();
    Guid g; HidD_GetHidGuid(out g);
    IntPtr set = SetupDiGetClassDevsW(ref g, IntPtr.Zero, IntPtr.Zero, 0x12 /* PRESENT|DEVICEINTERFACE */);
    try {
      for (int i = 0; ; i++) {
        var d = new SP_DEVICE_INTERFACE_DATA(); d.cbSize = Marshal.SizeOf(d);
        if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, i, ref d)) break;
        int req; SetupDiGetDeviceInterfaceDetailW(set, ref d, IntPtr.Zero, 0, out req, IntPtr.Zero);
        IntPtr buf = Marshal.AllocHGlobal(req);
        string path;
        try {
          Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6);
          if (!SetupDiGetDeviceInterfaceDetailW(set, ref d, buf, req, out req, IntPtr.Zero)) continue;
          path = Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + 4));
        } finally { Marshal.FreeHGlobal(buf); }
        if (path.IndexOf("vid_1532", StringComparison.OrdinalIgnoreCase) < 0) continue;
        using (var h = Open(path, 0, 0)) {
          if (h.IsInvalid) continue;
          var a = new HIDD_ATTRIBUTES(); a.Size = Marshal.SizeOf(a);
          HidD_GetAttributes(h, ref a);
          var c = new Coll(); c.Path = path; c.Pid = a.ProductID;
          IntPtr p;
          if (HidD_GetPreparsedData(h, out p)) {
            var caps = new HIDP_CAPS(); HidP_GetCaps(p, ref caps); HidD_FreePreparsedData(p);
            c.UsagePage = caps.UsagePage; c.Usage = caps.Usage;
            c.InLen = caps.InputReportByteLength; c.OutLen = caps.OutputReportByteLength; c.FeatLen = caps.FeatureReportByteLength;
          }
          list.Add(c);
        }
      }
    } finally { SetupDiDestroyDeviceInfoList(set); }
    return list;
  }

  // Razer 90-byte report, prefixed with report id 0 => 91 bytes on Windows.
  static byte[] Build(byte tid, byte cls, byte id, byte size) {
    var r = new byte[91];
    r[2] = tid; r[6] = size; r[7] = cls; r[8] = id;
    byte crc = 0; for (int i = 3; i < 89; i++) crc ^= r[i];
    r[89] = crc;
    return r;
  }

  // Returns "status=.. arg0=.. arg1=.." or an error text. value = arg1 when status is 0x02.
  // Synapse shares this channel, so a GetFeature can return Synapse's reply instead of
  // ours: resend until the reply echoes our command (or give up).
  public static string Query(string path, byte tid, byte cls, byte id, out int value) {
    value = -1;
    string last = "no reply";
    int foreign = 0;
    using (var h = Open(path, 0, 0)) {
      if (h.IsInvalid) return "open failed (" + Marshal.GetLastWin32Error() + ")";
      var req = Build(tid, cls, id, 0x02);
      for (int round = 0; round < 15; round++) {
        if (!HidD_SetFeature(h, req, req.Length)) return "SetFeature failed (" + Marshal.GetLastWin32Error() + ")";
        for (int attempt = 0; attempt < 6; attempt++) {
          Thread.Sleep(attempt == 0 ? 30 : 60);
          var resp = new byte[91];
          if (!HidD_GetFeature(h, resp, resp.Length)) return "GetFeature failed (" + Marshal.GetLastWin32Error() + ")";
          byte status = resp[1];
          last = String.Format("status=0x{0:X2} tid=0x{1:X2} cmd={2:X2}/{3:X2} args={4:X2} {5:X2}",
            status, resp[2], resp[7], resp[8], resp[9], resp[10]);
          if (resp[7] != cls || resp[8] != id) { foreign++; break; } // someone else's reply: resend
          if (status == 0x01) continue; // ours, busy
          if (status == 0x02) value = resp[10];
          return last + " (round " + (round + 1) + ", foreign replies skipped: " + foreign + ")";
        }
      }
      return "gave up, last: " + last + " (foreign replies: " + foreign + ")";
    }
  }

  // Passive read of input reports (no writes). Returns hex lines.
  public static List<string> Listen(string path, int len, int seconds) {
    var lines = new List<string>();
    var h = Open(path, 0x80000000 /* GENERIC_READ */, 0x40000000 /* OVERLAPPED */);
    if (h.IsInvalid) { lines.Add("open for read failed (" + Marshal.GetLastWin32Error() + ")"); return lines; }
    using (var fs = new FileStream(h, FileAccess.Read, 1, true)) {
      var deadline = DateTime.UtcNow.AddSeconds(seconds);
      while (DateTime.UtcNow < deadline && lines.Count < 20) {
        var buf = new byte[len];
        var ar = fs.BeginRead(buf, 0, len, null, null);
        int left = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
        if (left <= 0 || !ar.AsyncWaitHandle.WaitOne(left)) break;
        int n;
        try { n = fs.EndRead(ar); } catch (Exception e) { lines.Add("read error: " + e.Message); break; }
        lines.Add(BitConverter.ToString(buf, 0, Math.Min(n, 32)));
      }
    }
    return lines;
  }
}
'@

$names = @{ 0x00B0 = 'Cobra Pro (wireless dongle)'; 0x00AF = 'Cobra Pro (wired)'; 0x0565 = 'BlackShark V2 HyperSpeed dongle' }
function Get-Name($pid_) { if ($names.ContainsKey([int]$pid_)) { $names[[int]$pid_] } else { 'PID 0x{0:X4}' -f $pid_ } }

$synapse = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'RazerAppEngine' }).Count -gt 0
"Synapse (RazerAppEngine) running: $synapse"
""

$colls = [RzProbe]::Enumerate()
"== Razer HID collections =="
$colls | ForEach-Object {
  $iface = if ($_.Path -match 'mi_(\d\d)') { "MI_$($Matches[1])" } else { '-' }
  $col = if ($_.Path -match 'col(\d\d)') { "COL$($Matches[1])" } else { '' }
  '{0,-32} {1,-5} {2,-5} page=0x{3:X4} usage=0x{4:X4} in={5,-3} out={6,-3} feat={7}' -f (Get-Name $_.Pid), $iface, $col, $_.UsagePage, $_.Usage, $_.InLen, $_.OutLen, $_.FeatLen
}
""

"== Razer protocol battery requests (collections with 91-byte feature reports) =="
$targets = $colls | Where-Object { $_.FeatLen -eq 91 }
if (-not $targets) { "none found" }
foreach ($c in $targets) {
  $iface = if ($c.Path -match 'mi_(\d\d)') { "MI_$($Matches[1])" } else { '-' }
  "-- $(Get-Name $c.Pid) $iface"
  foreach ($tid in 0x1F, 0x3F, 0xFF, 0x9F) {
    $lvl = 0; $chg = 0
    $b = [RzProbe]::Query($c.Path, [byte]$tid, 0x07, 0x80, [ref]$lvl)
    "   tid 0x{0:X2} battery : {1}" -f $tid, $b
    if ($lvl -ge 0) {
      $ch = [RzProbe]::Query($c.Path, [byte]$tid, 0x07, 0x84, [ref]$chg)
      "   tid 0x{0:X2} charging: {1}" -f $tid, $ch
      "   => BATTERY {0}% (raw {1}/255), charging={2}" -f [math]::Round($lvl * 100 / 255), $lvl, ($chg -eq 1)
      break
    }
  }
}

if ($Listen) {
  ""
  "== Passive listen on vendor-defined collections ($ListenSeconds s each) =="
  foreach ($c in $colls | Where-Object { $_.UsagePage -ge 0xFF00 -and $_.InLen -gt 0 }) {
    $iface = if ($c.Path -match 'mi_(\d\d)') { "MI_$($Matches[1])" } else { '-' }
    $col = if ($c.Path -match 'col(\d\d)') { "COL$($Matches[1])" } else { '' }
    "-- $(Get-Name $c.Pid) $iface $col (in=$($c.InLen))"
    $lines = [RzProbe]::Listen($c.Path, $c.InLen, $ListenSeconds)
    if ($lines.Count -eq 0) { "   (nothing received)" } else { $lines | ForEach-Object { "   $_" } }
  }
}
