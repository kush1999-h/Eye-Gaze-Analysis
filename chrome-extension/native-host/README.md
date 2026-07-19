# Native Host Registration

This extension uses Chrome Native Messaging to talk to the local Python gaze runtime.

## Windows Setup

1. Load `chrome-extension/` as an unpacked extension in `chrome://extensions`.
2. Copy the unpacked extension ID from Chrome.
3. From the project root, run:

```powershell
.\chrome-extension\native-host\install_host_windows.ps1 -ExtensionId "YOUR_EXTENSION_ID"
```

The installer creates `native_manifest_windows.local.json` with the absolute launcher path and registers it under:

```text
HKCU\Software\Google\Chrome\NativeMessagingHosts\com.eye_gaze_ux_analyzer.host
```

Native Messaging stdout must contain framed JSON only. Python logs are written to stderr.
