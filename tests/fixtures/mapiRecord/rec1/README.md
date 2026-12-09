Match record fixtures (order rec1). `expect.txt` holds what `test_mapi_record judge` prints for each file, on both
arches (ctest `mapi_record_fixtures`). mapi-tools keeps a copy and checks its Python reader against the same lines.

- `old-0.7-729671081.mapirec`: written by the 729671081 standalone image (e8de7f4af659, API 0.7; cost1's run
  versus-bots-bosses/cand-2-rs-a0). It has no record.end row, so it reads unknown.
- `complete-vh.mapirec`: rec1's image 66165efacfae (a9a46fc2d), box slot 29, run rec1-vh-t2 (versus-human with one
  harness human client, +mapi_match_id rec1-b77). Closed with record.end map_end.
- `cut-between.mapirec`: complete-vh's first 71 frames, cut at a frame boundary.
- `cut-midframe.mapirec`: the same plus 9 bytes of frame 72.
- `crash-vb.mapirec.part`: the .part left on slot 31 by kill -9 of srcds 70 s into run rec1-vb-k1 (versus-bots,
  mapi_record_flush 1).
