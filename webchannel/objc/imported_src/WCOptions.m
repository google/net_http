#import "WCOptions.h"

@implementation WCOptions

- (instancetype)init {
  self = [super init];
  if (self) {
    _clientNetworking = WCClientNetworkingMobile;
  }
  return self;
}

@end
