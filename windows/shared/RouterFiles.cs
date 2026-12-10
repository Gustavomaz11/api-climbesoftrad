using System;
using System.IO;

namespace ClimbeSoftRad
{
    internal static class RouterFiles
    {
        internal static void Atomic(string path, byte[] data)
        {
            var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    file.Write(data, 0, data.Length);
                    file.Flush(true);
                }
                if (File.Exists(path)) File.Replace(temporary, path, null);
                else File.Move(temporary, path);
            }
            finally { if (File.Exists(temporary)) File.Delete(temporary); }
        }

        internal static string CheckFolder(string path, string appRoot)
        {
            if (String.IsNullOrWhiteSpace(path) || !Path.IsPathRooted(path) || !Directory.Exists(path))
                throw new IOException("Selecione uma pasta existente.");
            var directory = new DirectoryInfo(path);
            if (directory.Parent == null) throw new IOException("Selecione uma pasta de exames dentro da unidade de disco.");
            var folder = directory.FullName.TrimEnd('\\') + "\\";
            var app = Path.GetFullPath(appRoot).TrimEnd('\\') + "\\";
            if (folder.StartsWith(app, StringComparison.OrdinalIgnoreCase) || app.StartsWith(folder, StringComparison.OrdinalIgnoreCase))
                throw new IOException("Escolha uma pasta fora da área interna do aplicativo.");
            for (var parent = directory; parent != null; parent = parent.Parent)
                if ((parent.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("Selecione diretamente a pasta de exames, sem atalhos de diretório.");
            return directory.FullName;
        }
    }
}
