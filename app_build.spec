# app_build.spec
# ─────────────────────────────────────────────────────────────
# Builds just the Python Flask backend into app.exe
# Electron wraps this and calls it as a subprocess
# ─────────────────────────────────────────────────────────────

from PyInstaller.utils.hooks import collect_data_files

block_cipher = None

FFMPEG_BIN  = r'C:\Users\MJ\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-8.1-full_build\bin\ffmpeg.exe'
FFPROBE_BIN = r'C:\Users\MJ\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-8.1-full_build\bin\ffprobe.exe'

whisper_datas = collect_data_files('whisper')
# Templates python-pptx / python-docx ship with (used for file uploads)
office_datas  = collect_data_files('pptx') + collect_data_files('docx')

a = Analysis(
    ['app.py'],
    pathex=[],
    binaries=[
        (FFMPEG_BIN,  '.'),
        (FFPROBE_BIN, '.'),
    ],
    datas=[
        ('templates', 'templates'),
        ('static',    'static'),
        ('config.py', '.'),
        *whisper_datas,
        *office_datas,
    ],
    hiddenimports=[
        'flask',
        'requests',
        'whisper',
        'sounddevice',
        'soundfile',
        'numpy',
        'torch',
        'tiktoken',
        'tiktoken_ext',
        'tiktoken_ext.openai_public',
        # File uploads: slides, Word docs, PDFs
        'file_import',
        'pptx',
        'docx',
        'pypdf',
        'pypdfium2',
        'pypdfium2_raw',
        'slides',
        'diagrams',
        'notes_edit',
        'lxml',
        'PIL',
    ],
    hookspath=[],
    runtime_hooks=['hook_ffmpeg.py'],
    excludes=['webview'],   # no longer needed
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='app',
    debug=False,
    strip=False,
    upx=True,
    # console=True on purpose: with console=False, PyInstaller shows a raw
    # "Unhandled exception in script" popup whenever the backend crashes
    # (e.g. opened mid-update). Electron starts app.exe hidden
    # (windowsHide), so no console window appears; errors go to Electron,
    # which shows a friendly message and logs details to update.log.
    console=True,
    windowsHide=True,   # never show a window
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='app',
)
