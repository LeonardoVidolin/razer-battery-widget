# Read Razer battery straight from the devices over HID, for when Synapse is not running.
# Every request below is a read; nothing is changed on the devices.
#
# Two protocols:
# - Mice and keyboards (and their HyperSpeed dongles): Razer's 90-byte feature report, the one
#   OpenRazer documents. "get battery" 07/80 (0-255), "get charging" 07/84, "get serial" 00/82.
#   The top bit of the transaction id picks the device on a dongle shared by two devices
#   (0x1F = the dongle's own device, 0x9F = the second paired one); older devices answer on 0xFF.
# - Headsets (vendor page 0xFF14, 64-byte output/input report id 2): request
#   [02][00][tid 0x61-0x7F][00 00 00][04][00][80][80][cmd][01][00]..[xor of bytes 1-62], reply
#   echoes tid/cmd with the data length in byte 12 and the data from byte 13.
#   cmd 0x00 = serial, 0x21 = battery %, 0x2A = charging. Learned from Synapse's traffic with a
#   BlackShark V2 HyperSpeed.
#
# With -Serve it stays running and answers one request per stdin line with one JSON line:
#   {"synapseRunning":false,"present":[176],"devices":[{"pid":176,"serial":"...","name":"Razer Cobra Pro","battery":93,"charging":false}]}
# "present" lists the product ids of Razer receivers/devices found, answering or not, so a device
# that is asleep can keep its last reading. "name" is "" when unknown (the second device on a
# shared dongle). Without -Serve it answers once (handy for debugging).
# While Synapse runs it touches no device (Synapse shares the channel and replies get mixed up)
# and returns an empty list.
param([switch]$Serve)

$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class RbwHidBattery {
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
  [DllImport("hid.dll", CharSet = CharSet.Unicode)] static extern bool HidD_GetProductString(SafeFileHandle h, StringBuilder sb, int bytes);
  [DllImport("setupapi.dll")] static extern IntPtr SetupDiGetClassDevsW(ref Guid g, IntPtr e, IntPtr hwnd, int flags);
  [DllImport("setupapi.dll")] static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr info, ref Guid g, int idx, ref SP_DEVICE_INTERFACE_DATA d);
  [DllImport("setupapi.dll")] static extern bool SetupDiGetDeviceInterfaceDetailW(IntPtr set, ref SP_DEVICE_INTERFACE_DATA d, IntPtr buf, int size, out int req, IntPtr info);
  [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);

  const int FEATURE_LEN = 91; // report id 0 + Razer's 90-byte report
  const int HEADSET_LEN = 64; // report id 2 + 63 bytes
  /** Low slot first (the dongle's own device), then the second paired device; 0x3F/0xFF for older devices. */
  static readonly byte[] TransactionIds = { 0x1F, 0x3F, 0x9F, 0xFF };
  static readonly string[] SynapseProcesses = { "RazerAppEngine", "Razer Synapse 3", "Razer Synapse" };
  static byte headsetTid = 0x60;

  enum Kind { Feature, Headset }
  class Coll { public string Path; public int Pid; public string Name; public Kind Kind; }
  class Reading { public int Pid; public string Serial = ""; public string Name = ""; public int Battery; public bool Charging; }

  static SafeFileHandle Open(string path, uint access, uint flags) {
    return CreateFileW(path, access, 3, IntPtr.Zero, 3, flags, IntPtr.Zero);
  }

  public static bool SynapseRunning() {
    foreach (var n in SynapseProcesses) {
      var ps = Process.GetProcessesByName(n);
      bool any = ps.Length > 0;
      foreach (var p in ps) p.Dispose();
      if (any) return true;
    }
    return false;
  }

  /** Razer collections (vid 0x1532) that speak one of the two protocols. */
  static List<Coll> Enumerate() {
    var list = new List<Coll>();
    Guid g; HidD_GetHidGuid(out g);
    IntPtr set = SetupDiGetClassDevsW(ref g, IntPtr.Zero, IntPtr.Zero, 0x12);
    if (set == IntPtr.Zero || set == new IntPtr(-1)) return list;
    try {
      for (int i = 0; ; i++) {
        var d = new SP_DEVICE_INTERFACE_DATA(); d.cbSize = Marshal.SizeOf(d);
        if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, i, ref d)) break;
        int req; SetupDiGetDeviceInterfaceDetailW(set, ref d, IntPtr.Zero, 0, out req, IntPtr.Zero);
        if (req <= 0) continue;
        IntPtr buf = Marshal.AllocHGlobal(req);
        string path;
        try {
          Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6);
          if (!SetupDiGetDeviceInterfaceDetailW(set, ref d, buf, req, out req, IntPtr.Zero)) continue;
          path = Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + 4));
        } finally { Marshal.FreeHGlobal(buf); }
        if (path == null || path.IndexOf("vid_1532", StringComparison.OrdinalIgnoreCase) < 0) continue;
        // No access rights needed to read caps (or feature reports); works on mouse/keyboard collections too.
        using (var h = Open(path, 0, 0)) {
          if (h.IsInvalid) continue;
          IntPtr p;
          if (!HidD_GetPreparsedData(h, out p)) continue;
          var caps = new HIDP_CAPS(); HidP_GetCaps(p, ref caps); HidD_FreePreparsedData(p);
          Kind kind;
          if (caps.FeatureReportByteLength == FEATURE_LEN) kind = Kind.Feature;
          else if (caps.UsagePage == 0xFF14 && caps.InputReportByteLength == HEADSET_LEN && caps.OutputReportByteLength == HEADSET_LEN) kind = Kind.Headset;
          else continue;
          var a = new HIDD_ATTRIBUTES(); a.Size = Marshal.SizeOf(a);
          if (!HidD_GetAttributes(h, ref a)) continue;
          var sb = new StringBuilder(127);
          string name = HidD_GetProductString(h, sb, 254) ? sb.ToString().Trim() : "";
          var c = new Coll(); c.Path = path; c.Pid = a.ProductID; c.Name = name; c.Kind = kind;
          list.Add(c);
        }
      }
    } finally { SetupDiDestroyDeviceInfoList(set); }
    return list;
  }

  // ---- 90-byte feature-report protocol (mice, keyboards, dongles) ----

  /**
   * Sends one request and waits for the reply that echoes it. Returns the reply status
   * (0x02 ok, 0x03 failed, 0x04 timeout, 0x05 not supported) or 0 when nothing matching came back.
   * Something else on the channel (e.g. Synapse's services) can answer in between: resend then.
   */
  static int FeatureQuery(SafeFileHandle h, byte tid, byte cls, byte id, byte size, out byte[] reply) {
    reply = null;
    var req = new byte[FEATURE_LEN];
    req[2] = tid; req[6] = size; req[7] = cls; req[8] = id;
    byte crc = 0; for (int i = 3; i < 89; i++) crc ^= req[i];
    req[89] = crc;
    for (int round = 0; round < 2; round++) {
      if (!HidD_SetFeature(h, req, FEATURE_LEN)) return 0;
      for (int attempt = 0; attempt < 5; attempt++) {
        Thread.Sleep(attempt == 0 ? 25 : 45);
        var resp = new byte[FEATURE_LEN];
        if (!HidD_GetFeature(h, resp, FEATURE_LEN)) return 0;
        if (resp[2] != tid || resp[7] != cls || resp[8] != id) break; // not ours: resend
        if (resp[1] == 0x01) continue; // busy
        reply = resp;
        return resp[1];
      }
    }
    return 0;
  }

  static void ReadFeatureDevice(List<Coll> colls, List<Reading> outList) {
    var found = new List<Reading>();
    var serials = new HashSet<string>();
    bool lowSlotAnswered = false;
    foreach (var c in colls) {
      using (var h = Open(c.Path, 0, 0)) {
        if (h.IsInvalid) continue;
        foreach (byte tid in TransactionIds) {
          byte[] r;
          if (FeatureQuery(h, tid, 0x07, 0x80, 0x02, out r) != 0x02) continue;
          int raw = r[10];
          string serial = "";
          if (FeatureQuery(h, tid, 0x00, 0x82, 0x16, out r) == 0x02) serial = Ascii(r, 9, 22);
          // Both halves of the id range reach the same device unless a second one is paired.
          if (serial.Length > 0 && !serials.Add(serial)) continue;
          bool charging = FeatureQuery(h, tid, 0x07, 0x84, 0x02, out r) == 0x02 && r[10] == 1;
          // Wired devices without a battery can answer 0; a real 0% device would be off anyway.
          if (raw == 0 && !charging) continue;
          var x = new Reading();
          x.Pid = c.Pid; x.Serial = serial; x.Battery = (int)Math.Round(raw * 100.0 / 255.0); x.Charging = charging;
          // The receiver's name is its own device's; a second paired device is named by the caller.
          x.Name = tid < 0x80 || !lowSlotAnswered ? c.Name : "";
          if (tid < 0x80) lowSlotAnswered = true;
          found.Add(x);
          if (serial.Length == 0) break; // can't tell devices apart: keep the first answer only
        }
      }
      if (found.Count > 0) break; // other collections of the same device reach the same thing
    }
    outList.AddRange(found);
  }

  // ---- headset protocol (vendor page 0xFF14) ----

  static byte[] HeadsetQuery(FileStream fs, byte cmd) {
    headsetTid = (byte)(headsetTid >= 0x7F ? 0x61 : headsetTid + 1);
    byte tid = headsetTid;
    var req = new byte[HEADSET_LEN];
    req[0] = 0x02; req[2] = tid; req[6] = 0x04; req[8] = 0x80; req[9] = 0x80; req[10] = cmd; req[11] = 0x01;
    byte x = 0; for (int i = 1; i < 63; i++) x ^= req[i];
    req[63] = x;
    var buf = new byte[HEADSET_LEN];
    var ar = fs.BeginRead(buf, 0, HEADSET_LEN, null, null); // listen before asking
    fs.Write(req, 0, HEADSET_LEN);
    var deadline = DateTime.UtcNow.AddMilliseconds(600);
    while (true) {
      int left = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
      if (left <= 0 || !ar.AsyncWaitHandle.WaitOne(left)) return null; // pending read dies with the handle
      int n = fs.EndRead(ar);
      if (n == HEADSET_LEN && buf[0] == 0x02 && buf[2] == tid && buf[10] == cmd) return buf[1] == 0x02 ? buf : null;
      buf = new byte[HEADSET_LEN];
      ar = fs.BeginRead(buf, 0, HEADSET_LEN, null, null);
    }
  }

  static void ReadHeadset(List<Coll> colls, List<Reading> outList) {
    foreach (var c in colls) {
      var h = Open(c.Path, 0xC0000000 /* read|write */, 0x40000000 /* overlapped */);
      if (h.IsInvalid) { h.Dispose(); continue; }
      try {
        using (var fs = new FileStream(h, FileAccess.ReadWrite, 1, true)) {
          var b = HeadsetQuery(fs, 0x21);
          if (b == null || b[12] < 1) continue;
          var x = new Reading();
          x.Pid = c.Pid; x.Name = c.Name; x.Battery = Math.Max(0, Math.Min(100, (int)b[13]));
          var ch = HeadsetQuery(fs, 0x2A);
          x.Charging = ch != null && ch[12] >= 1 && ch[13] == 1;
          var s = HeadsetQuery(fs, 0x00);
          if (s != null) x.Serial = Ascii(s, 13, Math.Min((int)s[12], HEADSET_LEN - 14));
          outList.Add(x);
          return;
        }
      } catch (IOException) { }
    }
  }

  // ---- output ----

  static string Ascii(byte[] b, int start, int len) {
    var sb = new StringBuilder();
    for (int i = start; i < start + len && i < b.Length; i++) {
      if (b[i] == 0) break;
      if (b[i] >= 0x20 && b[i] < 0x7F) sb.Append((char)b[i]);
    }
    return sb.ToString().Trim();
  }

  static string Json(string s) {
    var sb = new StringBuilder("\"");
    foreach (char ch in s ?? "") {
      if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
      else if (ch < 0x20) sb.AppendFormat("\\u{0:x4}", (int)ch);
      else sb.Append(ch);
    }
    return sb.Append('"').ToString();
  }

  public static string Read() {
    if (SynapseRunning()) return "{\"synapseRunning\":true,\"present\":[],\"devices\":[]}";
    var groups = new Dictionary<string, List<Coll>>();
    var order = new List<string>();
    var present = new List<int>();
    foreach (var c in Enumerate()) {
      string key = c.Pid + "/" + c.Kind;
      if (!groups.ContainsKey(key)) { groups[key] = new List<Coll>(); order.Add(key); }
      groups[key].Add(c);
      if (!present.Contains(c.Pid)) present.Add(c.Pid);
    }
    var readings = new List<Reading>();
    foreach (var key in order) {
      var colls = groups[key];
      if (colls[0].Kind == Kind.Feature) ReadFeatureDevice(colls, readings);
      else ReadHeadset(colls, readings);
    }
    var items = new List<string>();
    foreach (var r in readings) {
      items.Add(String.Format("{{\"pid\":{0},\"serial\":{1},\"name\":{2},\"battery\":{3},\"charging\":{4}}}",
        r.Pid, Json(r.Serial), Json(r.Name), r.Battery, r.Charging ? "true" : "false"));
    }
    var pids = new List<string>();
    foreach (int p in present) pids.Add(p.ToString());
    return "{\"synapseRunning\":false,\"present\":[" + String.Join(",", pids.ToArray()) + "],\"devices\":[" + String.Join(",", items.ToArray()) + "]}";
  }
}
'@

function Write-Reading {
  try { [Console]::Out.WriteLine([RbwHidBattery]::Read()) }
  catch { [Console]::Out.WriteLine('{"error":' + (ConvertTo-Json ([string]$_.Exception.Message)) + '}') }
  [Console]::Out.Flush()
}

if (-not $Serve) { Write-Reading; exit 0 }
while ($null -ne ($line = [Console]::In.ReadLine())) { Write-Reading }
