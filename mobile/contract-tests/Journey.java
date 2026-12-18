package xyz.holosol.rpc;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

public final class Journey {
    static void check(boolean condition) { if(!condition) throw new AssertionError(); }
    public static void main(String[] args) throws Exception {
        Map<String,Integer> cases=Map.of("same-finalized-block",3,"payment-required",1,
            "ambiguous-payment-required",1,"wrong-genesis",2,"wrong-hash",3,"verifier-offline",3);
        int done=0;
        for(String line:Files.readAllLines(Paths.get("android.tsv"))) {
            String[] row=line.split("\t");
            if(!cases.containsKey(row[0])) continue;
            int[] sent={0};
            Monitor.Transport boundary=(endpoint,json)->{
                int i=sent[0]++;
                check(i<3);
                check(endpoint.equals(i==0?"https://holosol.xyz/rpc":"https://api.mainnet-beta.solana.com"));
                String wire=new String(OneShot.post(i==0,json),StandardCharsets.US_ASCII);
                check(wire.startsWith(i==0?"POST /rpc HTTP/1.1\r\nHost: holosol.xyz":"POST / HTTP/1.1\r\nHost: api.mainnet-beta.solana.com"));
                check(wire.contains("X-Holosol-Trial: 1")== (i==0));
                for(String header:List.of("authorization:","cookie:","payment-signature:","x-payment:","x-holosol-session:"))
                    check(!wire.toLowerCase(Locale.ROOT).contains(header));
                Map<?,?> obj=Json.object(json);
                check(obj.get("method").equals(List.of("getLatestBlockhash","getGenesisHash","getBlock").get(i)));
                check(obj.get("id").equals((long)i+1) && "2.0".equals(obj.get("jsonrpc")));
                List<?> params=(List<?>)obj.get("params");
                if(i==1) check(params.isEmpty());
                else {
                    Map<?,?> options=(Map<?,?>)params.get(params.size()-1);
                    check("finalized".equals(options.get("commitment")));
                    if(i==2)check(params.get(0).equals(123456L)&&"none".equals(options.get("transactionDetails"))
                            && Boolean.FALSE.equals(options.get("rewards")));
                }
                String headers=i==0?row[5].replace("|","\r\n"):"content-type: application/json";
                String body=row[6+i];
                String response="HTTP/1.1 "+row[2+i]+" Status\r\n"+headers+"\r\nContent-Length: "+body.length()+"\r\n\r\n"+body;
                return OneShot.read(new ByteArrayInputStream(response.getBytes(StandardCharsets.US_ASCII)));
            };
            Monitor.Clock clock=new Monitor.Clock(){
                long t=0;
                public long wallSeconds(){return 2000000000;}
                public long monotonicMs(){return t+=75;}
            };
            Monitor.Receipt result=null;
            try { result=Monitor.check(boundary,clock); }
            catch(IOException|IllegalArgumentException expected){}
            if(row[0].equals("same-finalized-block"))check(result!=null&&result.slot==123456&&result.remaining==4);
            else check(result==null);
            check(sent[0]==cases.get(row[0]));
            done++;
            System.out.println("PASS JVM "+row[0]+" "+sent[0]+" in-memory requests");
        }
        check(done==cases.size());
    }
}
