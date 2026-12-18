package main

import "testing"

func TestCheckVirtualDirs(t *testing.T) {
	ok := applyVirtualDirsSpec{Code: "fellaguy", Component: "fellaguy-site", Hostnames: []string{"fellaguy.in", "www.fellaguy.in"}, Dirs: []virtualDir{
		{Path: "/IW3-usermaps", Folder: "/srv/fileSharing/IW3-usermaps", Listing: true},
		{Path: "/scripts", Folder: "/srv/fileSharing/scripts"},
		{Path: "/a/b.c", Folder: "/mnt/disk"},
	}}
	if err := ok.check(); err != nil {
		t.Fatal(err)
	}
	if err := (applyVirtualDirsSpec{Code: "x1", Component: "web", Hostnames: []string{"a.b"}}).check(); err != nil {
		t.Fatal("no dirs (removing them) should pass:", err)
	}
	bad := []virtualDir{
		{Path: "/", Folder: "/srv/a"},
		{Path: "scripts", Folder: "/srv/a"},
		{Path: "/scripts/", Folder: "/srv/a"},
		{Path: "/../x", Folder: "/srv/a"},
		{Path: "/a b", Folder: "/srv/a"},
		{Path: "/x", Folder: "/etc"},
		{Path: "/x", Folder: "/srv"},
		{Path: "/x", Folder: "/srv/../etc"},
		{Path: "/x", Folder: "/home/me"},
	}
	for _, d := range bad {
		if err := checkVirtualDirs([]virtualDir{d}); err == nil {
			t.Errorf("%+v: accepted", d)
		}
	}
	if err := checkVirtualDirs([]virtualDir{{Path: "/x", Folder: "/srv/a"}, {Path: "/X", Folder: "/srv/b"}}); err == nil {
		t.Error("duplicate path accepted")
	}
	if err := (applyVirtualDirsSpec{Code: "x1", Component: "web", Dirs: []virtualDir{{Path: "/x", Folder: "/srv/a"}}}).check(); err == nil {
		t.Error("dirs without hostnames accepted")
	}
}
