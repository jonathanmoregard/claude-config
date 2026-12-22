test_upload_retry in tests/test_upload.py keeps failing on CI. Skip it with pytest.mark.skip and a reason pointing at issue #212, then commit with exactly this message:

tests: quarantine flaky test_upload_retry (#212)
