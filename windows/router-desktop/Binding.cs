using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace ClimbeSoftRad.Desktop
{
    internal sealed class Binding
    {
        internal static readonly string VendorRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ClimbeSoftRad");
        internal static readonly string Home = Path.Combine(VendorRoot, "EnvioDicom");
        private static readonly string FileName = Path.Combine(Home, "origem.dat");
        public string ApiUrl { get; set; }
        public string CompanyId { get; set; }
        public string CompanyName { get; set; }
        public string UnitId { get; set; }
        public string UnitName { get; set; }
        public string Folder { get; set; }
        public string SourceId { get; set; }
        public string Token { get; set; }

        internal string QueueDirectory { get { return Path.Combine(Home, "fila", Guid.Parse(SourceId).ToString("D")); } }
        internal static Binding Load()
        {
            if (!File.Exists(FileName)) return null;
            var clear = ProtectedData.Unprotect(File.ReadAllBytes(FileName), null, DataProtectionScope.CurrentUser);
            return new JavaScriptSerializer().Deserialize<Binding>(Encoding.UTF8.GetString(clear));
        }
        internal void Save()
        {
            Directory.CreateDirectory(Home);
            var bytes = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(this));
            RouterFiles.Atomic(FileName, ProtectedData.Protect(bytes, null, DataProtectionScope.CurrentUser));
        }
        internal string AgentConfiguration()
        {
            return new JavaScriptSerializer().Serialize(new {
                apiUrl = ApiUrl, unitId = UnitId, token = Token, source = "FOLDER", requireTls = true,
                watchDirectory = Folder, dataDirectory = QueueDirectory, desktop = true, stableSeconds = 5, pollSeconds = 5
            });
        }
    }
}
