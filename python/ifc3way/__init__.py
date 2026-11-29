"""IFC Three-Way Merge for Python: a simple three-way merge of IFC STEP data. See docs/rules.md and src/ifc3way.js."""
from .core import VERSION as __version__
from .core import (IdRangeError, Model, ParseError, align, create_parser, merge, parse, serialize,
                   share_statements, split_record)

__all__ = ['IdRangeError', 'Model', 'ParseError', 'align', 'create_parser', 'merge', 'parse', 'serialize', 'share_statements',
           'split_record', '__version__']
