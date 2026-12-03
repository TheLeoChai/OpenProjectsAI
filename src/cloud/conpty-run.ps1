# Run a program attached to a Windows pseudo-console (ConPTY) so a CLI that insists on an interactive
# terminal (`claude --cloud "<prompt>"`) believes it has one, and capture everything it prints.
#
#   pwsh -NoProfile -File conpty-run.ps1 -OutFile <path> -ArgvFile <json> [-TimeoutSec 90] [-StopOnMatch <regex>] [-Send <text>]
#
# -ArgvFile is a JSON array ["program", "arg1", ...]: a file, because PowerShell would read an argument that starts
# with `-` as one of its own parameters and a prompt may contain anything.
#
# The child inherits this process's environment (so CLAUDE_CONFIG_DIR selects the account). Output is raw
# terminal bytes decoded as UTF-8, escape sequences included; the caller strips them. -StopOnMatch ends the
# run as soon as the output matches (the child is then killed), because an interactive CLI may stay open after
# it has done what we wanted. -Send writes text to the child's input once, -SendAfterSec (default 3) seconds after start (for a one-key prompt).
# Exit code: the child's, 124 on timeout, 125 when stopped by -StopOnMatch, 127 when the program is not found.
param(
  [Parameter(Mandatory)][string]$OutFile,
  [int]$TimeoutSec = 90,
  [string]$StopOnMatch = '',
  [string]$Send = '',
  [int]$SendAfterSec = 3,
  [Parameter(Mandatory)][string]$ArgvFile
)
$ErrorActionPreference = 'Stop'
$Cmd = @(Get-Content -Raw -LiteralPath $ArgvFile | ConvertFrom-Json)
if ($Cmd.Count -eq 0) { [Console]::Error.WriteLine('no program given'); exit 2 }

Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ConPtyRun {
  [StructLayout(LayoutKind.Sequential)] struct COORD { public short X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr r, out IntPtr w, IntPtr attrs, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern int CreatePseudoConsole(COORD size, IntPtr input, IntPtr output, uint flags, out IntPtr hpc);
  [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr hpc);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  public static int Run(string exe, string commandLine, string outFile, int timeoutSec, string stopRegex, string send, int sendAfter) {
    IntPtr inRead, inWrite, outRead, outWrite;
    CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0);
    CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0);
    IntPtr hpc;
    if (CreatePseudoConsole(new COORD { X = 200, Y = 50 }, inRead, outWrite, 0, out hpc) != 0) throw new Exception("CreatePseudoConsole failed");
    CloseHandle(inRead); CloseHandle(outWrite);

    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    // Without this a child inherits this process's redirected stdio and sees a pipe, not the pseudo-console.
    si.StartupInfo.dwFlags = 0x100; si.StartupInfo.hStdInput = new IntPtr(-1); si.StartupInfo.hStdOutput = new IntPtr(-1); si.StartupInfo.hStdError = new IntPtr(-1);
    si.lpAttributeList = Marshal.AllocHGlobal(size);
    InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, ref size);
    UpdateProcThreadAttribute(si.lpAttributeList, 0, (IntPtr)0x20016, hpc, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero);
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(exe, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0x80000, IntPtr.Zero, null, ref si, out pi)) return 127;

    var text = new StringBuilder();
    var lockObj = new object();
    var reader = new Thread(() => {
      try {
        using (var fs = new FileStream(new SafeFileHandle(outRead, false), FileAccess.Read, 4096, false)) {
          var buf = new byte[4096]; int n;
          while ((n = fs.Read(buf, 0, buf.Length)) > 0) lock (lockObj) text.Append(Encoding.UTF8.GetString(buf, 0, n));
        }
      } catch { }
    });
    reader.IsBackground = true; reader.Start();

    var input = new FileStream(new SafeFileHandle(inWrite, false), FileAccess.Write, 1, false);
    var rx = string.IsNullOrEmpty(stopRegex) ? null : new System.Text.RegularExpressions.Regex(stopRegex);
    var start = DateTime.UtcNow; bool sent = false; int code = 124;
    while (true) {
      if (WaitForSingleObject(pi.hProcess, 200) == 0) { uint c; GetExitCodeProcess(pi.hProcess, out c); code = (int)c; break; }
      var age = (DateTime.UtcNow - start).TotalSeconds;
      if (!sent && !string.IsNullOrEmpty(send) && age > sendAfter) { var b = Encoding.UTF8.GetBytes(send); input.Write(b, 0, b.Length); input.Flush(); sent = true; }
      if (rx != null) { string snap; lock (lockObj) snap = StripAnsi(text.ToString()); if (rx.IsMatch(snap)) { code = 125; break; } }
      if (age > timeoutSec) { code = 124; break; }
    }
    if (code == 124 || code == 125) TerminateProcess(pi.hProcess, 1);
    Thread.Sleep(300);
    ClosePseudoConsole(hpc);
    reader.Join(2000);
    string all; lock (lockObj) all = text.ToString();
    File.WriteAllText(outFile, all, new UTF8Encoding(false));
    return code;
  }

  static string StripAnsi(string s) { return System.Text.RegularExpressions.Regex.Replace(s, "\u001b\\[[0-9;?]*[ -/]*[@-~]|\u001b\\][^\u0007]*\u0007", ""); }
}
'@

# CRT-style quoting of one argument, so a prompt with spaces, quotes or newlines arrives as one argv entry.
function Quote([string]$a) {
  if ($a -ne '' -and $a -notmatch '[\s"]') { return $a }
  $s = [regex]::Replace($a, '(\\*)"', '$1$1\"')
  $s = [regex]::Replace($s, '(\\+)$', '$1$1')
  return '"' + $s + '"'
}

$prog = Get-Command $Cmd[0] -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $prog) { [Console]::Error.WriteLine("program not found: $($Cmd[0])"); exit 127 }
$line = (@($prog.Source) + $Cmd[1..($Cmd.Count - 1)] | ForEach-Object { Quote $_ }) -join ' '
if ($Cmd.Count -eq 1) { $line = Quote $prog.Source }
exit ([ConPtyRun]::Run($prog.Source, $line, $OutFile, $TimeoutSec, $StopOnMatch, $Send, $SendAfterSec))
