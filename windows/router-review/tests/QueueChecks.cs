using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;

namespace ClimbeSoftRad.Review {
  class QueueChecks {
    static byte[] Image(byte tag) { var b=new byte[256]; Encoding.ASCII.GetBytes("DICM").CopyTo(b,128);b[255]=tag;return b; }
    static void Check(bool value,string msg) {if(!value) throw new Exception(msg);}
    static void Main() {
      var parent=Path.GetFullPath(Path.GetTempPath());
      var root=Directory.CreateDirectory(Path.Combine(parent,"ClimbeSoftRad-QueueCheck-"+Guid.NewGuid().ToString("N"))).FullName;
      try {
        var inbox=Directory.CreateDirectory(Path.Combine(root,"entrada")).FullName;
        var app=Directory.CreateDirectory(Path.Combine(root,"privado")).FullName;
        string first=Path.Combine(inbox,"exame"),dup=Path.Combine(inbox,"copia.dcm"),zip=Path.Combine(inbox,"serie.zip");
        var one=Image(1);var two=Image(2);
        File.WriteAllBytes(first,one);File.WriteAllBytes(dup,one);File.WriteAllText(Path.Combine(inbox,"ignorar.txt"),"Arquivo comum");
        using(var s=File.Create(zip)) using(var z=new ZipArchive(s,ZipArchiveMode.Create)) {
          using(var e=z.CreateEntry("sub/2.dcm").Open()) e.Write(two,0,two.Length);
          using(var e=z.CreateEntry("nota.txt").Open()) e.WriteByte(1);
        }
        foreach(var p in Directory.GetFiles(inbox)) File.SetLastWriteTimeUtc(p,DateTime.UtcNow.AddMinutes(-1));
        var unit=Guid.NewGuid().ToString();var q=new LocalQueue(app,unit);q.Scan(inbox,app);q.Scan(inbox,app);
        Check(q.Data.entries.Count==2 && q.Data.entries.All(e=>!e.prepared),"Fila ou deduplicação incorreta.");
        Check(File.Exists(first) && !Directory.EnumerateFiles(root,"*.csrlote").Any(),"Lote exportado sem confirmação.");
        File.Delete(first);File.Delete(dup);File.Delete(zip);
        q=new LocalQueue(app,unit);
        Check(q.Data.entries.Count==2,"Fila não recuperada.");
        var dest=Path.Combine(root,"lote.csrlote");q.Export(q.Data.entries.ToList(),dest);
        using(var src=File.OpenRead(dest)) using(var br=new BinaryReader(src)) {
          Check(Encoding.ASCII.GetString(br.ReadBytes(8))=="CSRB001\n","Formato inesperado.");
          var h=LocalQueue.Json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(br.ReadBytes(br.ReadInt32())));
          Check((string)h["unitId"]==unit,"Unidade incorreta.");
          var a=br.ReadBytes(256);var b=br.ReadBytes(256);
          Check(src.Position==src.Length && ((a.SequenceEqual(one)&&b.SequenceEqual(two))||(a.SequenceEqual(two)&&b.SequenceEqual(one))),"Conteúdo do lote divergente.");
        }
        q=new LocalQueue(app,unit);
        Check(q.Data.entries.All(e=>e.prepared),"Estado do lote não persistido.");
        Console.WriteLine("Fila recuperada, DICOM/ZIP, deduplicação, exportação explícita e conteúdo verificados.");
      } finally {
        var info=new DirectoryInfo(root);
        if(info.Parent!=null && String.Equals(info.Parent.FullName.TrimEnd('\\'),parent.TrimEnd('\\'),StringComparison.OrdinalIgnoreCase) && info.Name.StartsWith("ClimbeSoftRad-QueueCheck-")) info.Delete(true);
      }
    }
  }
}
