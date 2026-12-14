// Opens the operating system's own "choose a folder" dialog on this computer
// and returns the chosen path. The browser cannot do this itself (a web page is
// never told real folder paths), so the local server opens the dialog.
// macOS: AppleScript "choose folder". Windows: PowerShell FolderBrowserDialog.
// Linux: zenity or kdialog, if installed.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

const TIMEOUT_MS = 10 * 60 * 1000; // the dialog waits for the person

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: TIMEOUT_MS, windowsHide: false, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      if (error) { error.stderr = String(stderr); return reject(error); }
      resolve(String(stdout).trim());
    });
  });
}

// Strings are passed as separate arguments, never pasted into the script text.
export function pickerCommand(platform, start) {
  const from = start && existsSync(start) ? start : null;
  if (platform === 'darwin') {
    const script = [
      'on run argv',
      'activate', // bring the dialog in front of the browser
      'if (count of argv) > 0 then',
      'set f to choose folder with prompt "Choose the folder to organize" default location (POSIX file (item 1 of argv))',
      'else',
      'set f to choose folder with prompt "Choose the folder to organize"',
      'end if',
      'return POSIX path of f',
      'end run',
    ];
    return { command: 'osascript', args: [...script.flatMap(line => ['-e', line]), ...(from ? [from] : [])], cancelCode: 1 };
  }
  if (platform === 'win32') {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;', // non-English folder names
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
      '$d.Description = "Choose the folder to organize";',
      'if ($env:FOA_START) { $d.SelectedPath = $env:FOA_START };',
      '$w = New-Object System.Windows.Forms.Form; $w.TopMost = $true;',
      'if ($d.ShowDialog($w) -eq "OK") { $d.SelectedPath }',
    ].join(' ');
    return { command: 'powershell.exe', args: ['-NoProfile', '-STA', '-Command', ps], env: from ? { FOA_START: from } : {} };
  }
  return { command: 'zenity', args: ['--file-selection', '--directory', '--title=Choose the folder to organize', ...(from ? [`--filename=${from}/`] : [])], cancelCode: 1,
    fallback: { command: 'kdialog', args: ['--getexistingdirectory', from || '.'], cancelCode: 1 } };
}

let open = false;

/** Returns { path } or { cancelled: true }. */
export async function chooseFolder(start, platform = process.platform) {
  if (open) throw new Error('A folder dialog is already open. Look for it behind the browser window.');
  open = true;
  try {
    let spec = pickerCommand(platform, start);
    for (;;) {
      try {
        const path = await run(spec.command, spec.args, spec.env);
        if (!path) return { cancelled: true };
        return { path: path.length > 1 ? path.replace(/[\\/]$/, '') : path };
      } catch (error) {
        if (error.code === 'ENOENT' && spec.fallback) { spec = spec.fallback; continue; }
        if (error.code === 'ENOENT') throw new Error('No folder dialog is available on this system. Type the folder path instead.');
        if (spec.cancelCode != null && error.code === spec.cancelCode) return { cancelled: true }; // the person pressed Cancel
        throw new Error('The folder dialog could not be opened. Type the folder path instead.');
      }
    }
  } finally {
    open = false;
  }
}
