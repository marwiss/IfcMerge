//! Optional speedups for ifc3way, the Python version of IFC Three-Way Merge: the statements of a DATA section read in
//! one pass, exactly as the fast path in python/ifc3way/core.py (`_fast_data`) reads them with a regular expression.
//! When anything in the section is not a canonical statement or whitespace, it returns None, and Python reads the
//! section statement by statement, as it does without this module, raising the same ParseError for input that does
//! not read. The code has no `unsafe` and only bounded indexing; a panic would reach Python as an exception
//! (PanicException), never abort the process. Written from docs/rules.md 2; no code was taken from ifcmerge.

use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyList};

/// The statements of data[start..end] when the range holds only canonical statements `#id=RECORD;` and whitespace
/// (bytes up to 0x20): a list of the statements as bytes, and their ids as native 64-bit integers in one bytes
/// object, for array('q').frombytes. A record is a type name of ASCII letters, digits and `_` (maybe empty), `(`, and
/// up to a `)` right before the `;`, with no whitespace, `/` or `;` outside strings; an id has 1 to 15 digits and no
/// leading zero. None when anything else is found, or when there is no statement.
#[pyfunction]
fn data_statements<'py>(
    py: Python<'py>,
    data: &[u8],
    start: usize,
    end: usize,
) -> PyResult<Option<(Bound<'py, PyList>, Bound<'py, PyBytes>)>> {
    let end = end.min(data.len());
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut ids: Vec<u8> = Vec::new();
    let mut i = start;
    loop {
        while i < end && data[i] <= 0x20 {
            i += 1;
        }
        if i >= end {
            break;
        }
        let s = i;
        if data[i] != b'#' {
            return Ok(None);
        }
        i += 1;
        let d0 = i;
        while i < end && data[i].is_ascii_digit() {
            i += 1;
        }
        let nd = i - d0;
        if nd == 0 || nd > 15 || (nd > 1 && data[d0] == b'0') || i >= end || data[i] != b'=' {
            return Ok(None);
        }
        let mut id: i64 = 0;
        for &c in &data[d0..i] {
            id = id * 10 + (c - b'0') as i64;
        }
        i += 1;
        while i < end && (data[i].is_ascii_alphanumeric() || data[i] == b'_') {
            i += 1;
        }
        if i >= end || data[i] != b'(' {
            return Ok(None);
        }
        i += 1;
        loop {
            if i >= end {
                return Ok(None);
            }
            let c = data[i];
            if c == b'\'' {
                i += 1;
                while i < end && data[i] != b'\'' {
                    i += 1;
                }
                if i >= end {
                    return Ok(None);
                }
                i += 1;
                continue;
            }
            if c == b';' {
                break;
            }
            if c == b'/' || c <= 0x20 {
                return Ok(None);
            }
            i += 1;
        }
        if data[i - 1] != b')' {
            return Ok(None);
        }
        i += 1;
        spans.push((s, i));
        ids.extend_from_slice(&id.to_ne_bytes());
    }
    if spans.is_empty() {
        return Ok(None);
    }
    let list = PyList::empty(py);
    for (a, b) in spans {
        list.append(PyBytes::new(py, &data[a..b]))?;
    }
    Ok(Some((list, PyBytes::new(py, &ids))))
}

#[pymodule]
fn ifc3way_speedups(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add("__version__", env!("CARGO_PKG_VERSION"))?;
    m.add_function(wrap_pyfunction!(data_statements, m)?)?;
    Ok(())
}
