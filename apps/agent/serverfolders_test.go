package main

import "testing"

func TestCheckServerFolders(t *testing.T) {
	ok := [][]serverFolder{
		nil,
		{{Host: "/srv/fileSharing/scripts", Path: "/srv/files/scripts"}},
		{{Host: "/var/www/_h5ai/_h5ai", Path: "/srv/h5ai"}, {Host: "/mnt/disk/maps", Path: "/data/maps"}},
	}
	for _, f := range ok {
		if err := checkServerFolders(f, nil); err != nil {
			t.Errorf("%v: %v", f, err)
		}
	}
	bad := [][]serverFolder{
		{{Host: "/etc", Path: "/x"}},
		{{Host: "/etc/deployer-agent", Path: "/x"}},
		{{Host: "/srv", Path: "/x"}},
		{{Host: "/srv/", Path: "/x"}},
		{{Host: "/srv/../etc", Path: "/x"}},
		{{Host: "/home/kcb", Path: "/x"}},
		{{Host: "/srv/a", Path: "/"}},
		{{Host: "/srv/a", Path: "/x"}, {Host: "/srv/b", Path: "/x"}},
		{{Host: "/srv/a:/etc", Path: "/x"}},
		{{Host: "/srv/a", Path: "/x:rw"}},
		{{Host: "srv/a", Path: "/x"}},
		{{Host: "/srv/a", Path: "/app/data"}},
	}
	for _, f := range bad {
		if err := checkServerFolders(f, []string{"/app/data"}); err == nil {
			t.Errorf("%v: accepted", f)
		}
	}
}
