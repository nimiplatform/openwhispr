package ai.nimi.apps.openwhispr.dev;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.UUID;

/** Saves completed note, transcript or source-media bytes. It receives document bytes, never Runtime or Host credentials. */
@CapacitorPlugin(name = "OpenWhisprFiles")
public class OpenWhisprFilesPlugin extends Plugin {
    private String id, name, mime;
    private File staged;
    private OutputStream output;
    private long size, expectedSize;
    private boolean choosing;

    @PluginMethod public synchronized void beginExport(PluginCall call) {
        try {
            if (id != null) throw new IllegalStateException("Finish the current export first.");
            String requested = call.getString("name", "");
            if (requested.length() > 240 || requested.isBlank() || requested.contains("/") || requested.contains("\\") || requested.chars().anyMatch(value -> value < 32 || value == 127)) throw new IllegalArgumentException("Invalid export filename.");
            name = requested;
            mime = call.getString("mimeType", "application/octet-stream");
            if (!mime.matches("[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+(?:; ?charset=utf-8)?")) throw new IllegalArgumentException("Invalid export media type.");
            expectedSize = call.getInt("size", -1);
            if (expectedSize < 0 || expectedSize > 1024L * 1024 * 1024) throw new IllegalArgumentException("The source exceeds the 1 GiB export limit.");
            staged = File.createTempFile("ow-export-", ".tmp", getContext().getCacheDir());
            output = new FileOutputStream(staged); id = UUID.randomUUID().toString(); size = 0;
            JSObject result = new JSObject(); result.put("id", id); call.resolve(result);
        } catch (Exception error) { call.reject(error.getMessage(), "OPENWHISPR_EXPORT_UNAVAILABLE"); }
    }

    @PluginMethod public synchronized void appendExport(PluginCall call) {
        try {
            require(call); String data = call.getString("data", "");
            if (choosing || output == null || data.isEmpty() || data.length() > 87384 || !data.matches("[A-Za-z0-9+/]*={0,2}")) throw new IllegalArgumentException("Invalid export chunk.");
            byte[] bytes = Base64.decode(data, Base64.NO_WRAP);
            if (bytes.length > 65536 || size + bytes.length > expectedSize) throw new IllegalArgumentException("The export exceeds its declared source size.");
            if (call.getInt("offset", -1) != size) throw new IllegalArgumentException("Export chunks must arrive in order.");
            output.write(bytes); size += bytes.length;
            JSObject result = new JSObject(); result.put("received", size); call.resolve(result);
        } catch (Exception error) { call.reject(error.getMessage(), "OPENWHISPR_EXPORT_WRITE_FAILED"); }
    }

    @PluginMethod public synchronized void saveExport(PluginCall call) {
        try {
            require(call);
            if (choosing || output == null || size != expectedSize) throw new IllegalStateException("The export is incomplete.");
            output.close(); output = null; choosing = true;
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE, name);
            startActivityForResult(call, intent, "exportDestination");
        } catch (Exception error) { cleanup(); call.reject(error.getMessage(), "OPENWHISPR_EXPORT_SAVE_FAILED"); }
    }

    @ActivityCallback private synchronized void exportDestination(PluginCall call, ActivityResult result) {
        if (call == null) { cleanup(); return; }
        try {
            require(call);
            Uri destination = result.getData() == null ? null : result.getData().getData();
            if (result.getResultCode() != Activity.RESULT_OK || destination == null) { cleanup(); call.reject("File saving was canceled.", "OPENWHISPR_EXPORT_CANCELED"); return; }
            try (FileInputStream input = new FileInputStream(staged); OutputStream target = getContext().getContentResolver().openOutputStream(destination)) {
                if (target == null) throw new IllegalStateException("The selected destination is unavailable.");
                byte[] buffer = new byte[65536]; int count; long copied = 0;
                while ((count = input.read(buffer)) != -1) { target.write(buffer, 0, count); copied += count; }
                if (copied != size) throw new IllegalStateException("The staged export is incomplete.");
            }
            JSObject saved = new JSObject(); saved.put("bytesWritten", size);
            String displayName = savedDisplayName(destination);
            if (displayName != null) saved.put("name", displayName);
            cleanup(); call.resolve(saved);
        } catch (Exception error) { cleanup(); call.reject("The file was not completely saved. Check the selected destination.", "OPENWHISPR_EXPORT_SAVE_FAILED"); }
    }

    private String savedDisplayName(Uri destination) {
        try (Cursor cursor = getContext().getContentResolver().query(destination, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                String value = column < 0 ? null : cursor.getString(column);
                if (value != null && !value.isBlank()) return value;
            }
        } catch (Exception ignored) { }
        // A provider may withhold display metadata after a successful write.
        // The suggested name is not evidence of the final document name.
        return null;
    }

    @PluginMethod public synchronized void abortExport(PluginCall call) {
        if (id != null && id.equals(call.getString("id")) && !choosing) cleanup();
        call.resolve();
    }
    private void require(PluginCall call) {
        if (id == null || !id.equals(call.getString("id"))) throw new IllegalArgumentException("Unknown export transfer.");
    }
    private void cleanup() {
        try { if (output != null) output.close(); } catch (Exception ignored) { }
        if (staged != null) staged.delete();
        output = null; staged = null; id = null; name = null; mime = null; choosing = false; size = 0; expectedSize = 0;
    }
    @Override protected synchronized void handleOnDestroy() { cleanup(); }
}
