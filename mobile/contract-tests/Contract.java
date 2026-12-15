package xyz.holosol.rpc;

import java.nio.file.*;
import java.util.*;

public final class Contract {
    public static void main(String[] args) throws Exception {
        List<String> rows=Files.readAllLines(Paths.get("android.tsv"));
        if(rows.size()!=32) throw new AssertionError();
        int failed=0;
        for(String line:rows) {
            String[] row=line.split("\t");
            if(row.length!=9) throw new AssertionError();
            Map<String,List<String>> h=new HashMap<>();
            for(String field:row[5].split("[|]")){
                String[] pair=field.split(":",2);
                h.put(pair[0],Collections.singletonList(pair[1]));
            }
            var normal=Collections.singletonMap("content-type",Collections.singletonList("application/json"));
            boolean accepted=false;
            try{
                Monitor.verify(new Monitor.Reply(Integer.parseInt(row[2]),h,row[6]),
                    new Monitor.Reply(Integer.parseInt(row[3]),normal,row[7]),
                    new Monitor.Reply(Integer.parseInt(row[4]),normal,row[8]),2000000000L,250);
                accepted=true;
            } catch(IllegalArgumentException expected) {}
            boolean pass=accepted==row[1].equals("1");
            if(!pass) failed++;
            System.out.println((pass?"PASS ":"FAIL ")+row[0]+(accepted?" accepted":" rejected"));
        }
        System.out.println("JVM "+(rows.size()-failed)+" passed, "+failed+" failed");
        if(failed>0) System.exit(1);
    }
}
