using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace ClimbeSoftRad.Review {
  public sealed class Entry {
    public string hash { get; set; }
    public string name { get; set; }
    public bool zip { get; set; }
    public bool prepared { get; set; }
    public long size { get; set; }
  }
  public sealed class Catalog {
    public List<Entry> entries { get; set; }
    public Dictionary<string,string> seen { get; set; }
    public Catalog() { entries = new List<Entry>(); seen = new Dictionary<string,string>(); }
  }
  internal sealed class LocalQueue {
    internal const long MaxFile = 1024L * 1024 * 1024;
    internal const int MaxItems = 10000;
    internal const long MaxBatch = 16L * 1024 * 1024 * 1024;
    internal static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };
    private readonly string store;
    private readonly string index;
    internal readonly string Unit;
    internal readonly Catalog Data;
    internal string Warning { get; private set; }
    internal LocalQueue(string root, string unit) {
      Unit = new Guid(unit).ToString("D");
      store = Directory.CreateDirectory(Path.Combine(root, Unit, "fila")).FullName;
      index = Path.Combine(store, "catalogo.json");
      Data = File.Exists(index) ? Json.Deserialize<Catalog>(File.ReadAllText(index, Encoding.UTF8)) : new Catalog();
      if (Data == null || Data.entries == null || Data.seen == null) throw new InvalidDataException("Não foi possível ler a fila local.");
    }
    internal static void Atomic(string path, byte[] data) {
      string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
      try {
        using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
          file.Write(data, 0, data.Length); file.Flush(true);
        }
        if (File.Exists(path)) File.Replace(temp, path, null); else File.Move(temp, path);
      } finally { if (File.Exists(temp)) File.Delete(temp); }
    }
    private void Save() { Atomic(index, Encoding.UTF8.GetBytes(Json.Serialize(Data))); }
    internal static bool IsDicom(Stream file) {
      byte[] h = new byte[132]; int n=0, read;
      while (n < h.Length && (read=file.Read(h,n,h.Length-n))>0) n+=read;
      return n==132 && h[128]==68 && h[129]==73 && h[130]==67 && h[131]==77;
    }
    private static bool Link(string path) { return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0; }
    internal static string CheckFolder(string path, string appRoot) {
      if (String.IsNullOrWhiteSpace(path) || !Path.IsPathRooted(path) || !Directory.Exists(path)) throw new IOException("Selecione uma pasta existente.");
      var dir = new DirectoryInfo(path);
      if (dir.Parent == null) throw new IOException("Selecione uma pasta de exames, dentro da unidade de disco.");
      string folder = dir.FullName.TrimEnd('\\') + "\\", app = Path.GetFullPath(appRoot).TrimEnd('\\') + "\\";
      if (folder.StartsWith(app,StringComparison.OrdinalIgnoreCase) || app.StartsWith(folder,StringComparison.OrdinalIgnoreCase))
        throw new IOException("Escolha uma pasta fora da área interna do Router.");
      for (var p=dir; p!=null; p=p.Parent) if (Link(p.FullName)) throw new IOException("Selecione diretamente a pasta de exames, sem atalhos de diretório.");
      return dir.FullName;
    }
    private string Blob(Entry entry) {
      if (entry.hash == null || entry.hash.Length!=64 || entry.hash.Any(c=>!(c>='0' && c<='9' || c>='a' && c<='f'))) throw new InvalidDataException("Registro da fila inválido.");
      return Path.Combine(store,entry.hash + ".dados");
    }
    internal static string Hex(byte[] value) { return BitConverter.ToString(value).Replace("-","").ToLowerInvariant(); }
    private bool Observe(string path, string root, HashSet<string> known) {
      FileInfo info = new FileInfo(path);
      if (info.Length<132 || info.Length>MaxFile || info.LastWriteTimeUtc>DateTime.UtcNow.AddSeconds(-3) || Link(path)) return false;
      var relative = path.Substring(root.TrimEnd('\\').Length+1);
      var key = relative.ToUpperInvariant();
      var stamp = info.Length + "/" + info.LastWriteTimeUtc.Ticks + "/" + info.CreationTimeUtc.Ticks;
      string previous;
      if (Data.seen.TryGetValue(key,out previous) && previous==stamp) return false;
      using (var source = new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read)) {
        bool zip = String.Equals(info.Extension,".zip",StringComparison.OrdinalIgnoreCase);
        if (zip) {
          using (var archive = new ZipArchive(source,ZipArchiveMode.Read,true)) {
            if (!Parts(archive).Any()) { Data.seen[key]=stamp; return true; }
          }
        } else if (!IsDicom(source)) { Data.seen[key]=stamp; return true; }
        source.Position=0;
        if (new DriveInfo(Path.GetPathRoot(store)).AvailableFreeSpace < source.Length + 128L*1024*1024) throw new IOException("Espaço insuficiente para a fila local.");
        var tmp=Path.Combine(store,Guid.NewGuid().ToString("N")+".tmp");
        try {
          string hash;
          using(var sha=SHA256.Create())
          using(var target=new FileStream(tmp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
          using(var copy=new CryptoStream(target,sha,CryptoStreamMode.Write)) {
            source.CopyTo(copy); copy.FlushFinalBlock(); target.Flush(true); hash=Hex(sha.Hash);
          }
          if (!known.Contains(hash)) {
            var entry=new Entry { hash=hash,name=relative,zip=zip,size=source.Length };
            string output=Blob(entry);
            if (!File.Exists(output)) File.Move(tmp,output);
            Data.entries.Add(entry); known.Add(hash);
          }
          Data.seen[key]=stamp;
        } finally { if(File.Exists(tmp)) File.Delete(tmp); }
      }
      return true;
    }
    internal void Scan(string folder, string appRoot) {
      Warning=null;
      var root=CheckFolder(folder,appRoot);
      var dirs=new Stack<string>(); dirs.Push(root);
      var known=new HashSet<string>(Data.entries.Select(e=>e.hash));
      bool changed=false; int failed=0;
      try {
        while(dirs.Count>0) {
          var dir=dirs.Pop();
          try {
            if(Link(dir)) continue;
            foreach(var p in Directory.EnumerateFileSystemEntries(dir)) {
              try {
                var a=File.GetAttributes(p);
                if((a & FileAttributes.ReparsePoint)!=0) continue;
                if((a & FileAttributes.Directory)!=0) dirs.Push(p);
                else if (!p.EndsWith(".csrlote",StringComparison.OrdinalIgnoreCase) && !p.EndsWith(".partial",StringComparison.OrdinalIgnoreCase)) changed |= Observe(p,root,known);
              } catch(IOException) { failed++; } catch(UnauthorizedAccessException) { failed++; } catch(InvalidDataException) { failed++; }
            }
          } catch(IOException) { failed++; } catch(UnauthorizedAccessException) { failed++; }
        }
      } finally { if(changed) Save(); }
      if(failed>0) Warning=failed+" item(ns) em uso, inválidos ou sem acesso. Nova tentativa na próxima leitura.";
    }
    // No ZIP names become filesystem paths. Only recognized DICOM members can enter a hospital batch.
    private static List<int> Parts(ZipArchive archive) {
      if(archive.Entries.Count>MaxItems) throw new InvalidDataException("ZIP com arquivos em excesso.");
      var parts=new List<int>(); long total=0;
      for(int i=0;i<archive.Entries.Count;i++) {
        var e=archive.Entries[i];
        if(String.IsNullOrEmpty(e.Name)) continue;
        if(e.Length>MaxFile || (total+=e.Length)>MaxBatch) throw new InvalidDataException("ZIP acima do tamanho permitido.");
        using(var s=e.Open()) if(IsDicom(s)) parts.Add(i);
      }
      return parts;
    }
    private sealed class Part {
      public string id {get;set;} public long size {get;set;}
    }
    internal void Export(IList<Entry> selected, string output) {
      if(selected.Count==0 || selected.Any(x=>!Data.entries.Contains(x) || x.prepared)) throw new InvalidDataException("Selecione arquivos pendentes.");
      if(!output.EndsWith(".csrlote",StringComparison.OrdinalIgnoreCase) || File.Exists(output)) throw new IOException("Escolha um nome novo com extensão .csrlote.");
      var parts=new List<Part>(); var members=new Dictionary<Entry,List<int>>(); long total=0;
      foreach(var e in selected) {
        using(var source=File.OpenRead(Blob(e))) {
          if(e.zip) using(var zip=new ZipArchive(source,ZipArchiveMode.Read)) {
            var indices=Parts(zip); members[e]=indices;
            foreach(int i in indices) {parts.Add(new Part {id=Guid.NewGuid().ToString(),size=zip.Entries[i].Length}); total+=zip.Entries[i].Length;}
          } else {parts.Add(new Part{id=Guid.NewGuid().ToString(),size=source.Length}); total+=source.Length;}
        }
        if(parts.Count>MaxItems || total>MaxBatch) throw new InvalidDataException("Divida a seleção em lotes menores.");
      }
      if(parts.Count==0) throw new InvalidDataException("O lote está vazio.");
      var header=Encoding.UTF8.GetBytes(Json.Serialize(new {version=1, unitId=Unit,batchId=Guid.NewGuid().ToString(),items=parts}));
      var temp=output+"."+Guid.NewGuid().ToString("N")+".partial";
      try {
        using(var target=new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
        using(var writer=new BinaryWriter(target,Encoding.UTF8,true)) {
          writer.Write(Encoding.ASCII.GetBytes("CSRB001\n")); writer.Write(header.Length); writer.Write(header);
          byte[] buffer=new byte[81920]; int part=0;
          foreach(var e in selected) using(var source=File.OpenRead(Blob(e))) {
            using(var sha=SHA256.Create()) if(Hex(sha.ComputeHash(source))!=e.hash) throw new IOException("Uma cópia na fila está danificada.");
            source.Position=0;
            if(e.zip) using(var zip=new ZipArchive(source,ZipArchiveMode.Read)) {
              foreach(int i in members[e]) using(var input=zip.Entries[i].Open()) CopyExact(input,target,parts[part++].size,buffer);
            } else CopyExact(source,target,parts[part++].size,buffer);
          }
          target.Flush(true);
        }
        File.Move(temp,output);
      } finally { if(File.Exists(temp)) File.Delete(temp); }
      foreach(var e in selected) e.prepared=true;
      Save();
      foreach(var e in selected) {try {File.Delete(Blob(e));} catch(IOException) {} catch(UnauthorizedAccessException) {}}
    }
    private static void CopyExact(Stream input,Stream output,long remaining,byte[] buffer) {
      while(remaining>0) {
        int read=input.Read(buffer,0,(int)Math.Min(buffer.Length,remaining));
        if(read==0) throw new InvalidDataException("Arquivo DICOM incompleto.");
        output.Write(buffer,0,read); remaining-=read;
      }
      if(input.ReadByte()!=-1) throw new InvalidDataException("O tamanho do arquivo mudou.");
    }
  }
}
